// TS-only: ToolService behaviour of spec 01 §3.10 not covered by a ported Python test: the agent ->
// global executor fallback, the LLM-visible error strings, the AgentToolError when the fallback
// fails, malformed arguments, and batch results kept in input order (sequential and parallel,
// bounded by maxParallelTools). Tool names, ids, errors and concurrency limits are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentToolError,
  createRunContext,
  RunnerConfig,
  ToolExecutionSummary,
  ToolService,
} from "../../src/index.js";
import { agentWith, fakeExecutor, ident, runs, text, toolCall } from "./services-fakes.js";

const failing = (msg: string) => {
  const ex = fakeExecutor([]);
  ex.executeToolCalls.mockRejectedValue(new Error(msg));
  return ex;
};

describe("ToolService.executeToolCall", () => {
  it("falls back to the global executor when the agent's throws or returns nothing", async () => {
    await fc.assert(
      fc.asyncProperty(ident, text, fc.boolean(), async (name, msg, throws) => {
        const own = throws ? failing(msg) : fakeExecutor([]);
        if (!throws) own.executeToolCalls.mockResolvedValue([]);
        const global = fakeExecutor([name], "global-srv");
        const [result, meta] = await new ToolService({ toolExecutor: global }).executeToolCall(
          agentWith({}, own),
          toolCall(name, "id-1"),
          createRunContext(),
        );
        expect(global.executeToolCalls).toHaveBeenCalledOnce();
        expect(result).toEqual({ role: "tool", tool_call_id: "id-1", content: "done" });
        expect(meta).toMatchObject({ tool_name: name, server_name: "global-srv", success: true });
      }),
      runs,
    );
  });

  it("raises AgentToolError when the global executor fails", async () => {
    await fc.assert(
      fc.asyncProperty(ident, text, async (name, msg) => {
        const e = await new ToolService({ toolExecutor: failing(msg) })
          .executeToolCall(
            agentWith(),
            toolCall(name, "id-1", '{"a": 1}'),
            createRunContext({ runId: "r9" }),
          )
          .catch((x: unknown) => x);
        expect(e).toBeInstanceOf(AgentToolError);
        expect((e as AgentToolError).message).toBe(`Tool execution failed: ${msg}`);
        expect((e as AgentToolError).toolName).toBe(name);
        expect((e as AgentToolError).toolArgs).toEqual({ a: 1 });
      }),
      runs,
    );
  });

  it("answers 'not available' when no executor ran it (even after the agent's failed)", async () => {
    await fc.assert(
      fc.asyncProperty(ident, fc.option(text, { nil: null }), async (name, msg) => {
        const agent = agentWith({}, msg === null ? null : failing(msg));
        const [result, meta] = await new ToolService().executeToolCall(
          agent,
          toolCall(name, "x"),
          createRunContext(),
        );
        expect(result).toEqual({
          role: "tool",
          tool_call_id: "x",
          content: `Error: Tool '${name}' not available`,
        });
        expect(meta.success).toBe(false);
        expect(meta.error).toBe(`Tool '${name}' not available`);
      }),
      runs,
    );
  });

  it("runs a call with malformed JSON arguments with empty arguments", async () => {
    await fc.assert(
      fc.asyncProperty(
        ident,
        fc.constantFrom("{", "{'a': 1}", "nope", "[1,"),
        async (name, raw) => {
          const seen: unknown[] = [];
          const agent = agentWith({}, fakeExecutor([name]));
          agent.onToolCall = (_a, _n, args) => void seen.push(args);
          const [, meta] = await new ToolService().executeToolCall(
            agent,
            toolCall(name, "x", raw),
            createRunContext(),
          );
          expect(seen).toEqual([{}]);
          // The executor still receives the raw argument string, as in Python.
          expect(
            (agent.toolExecutor as unknown as ReturnType<typeof fakeExecutor>).executeToolCalls.mock
              .calls[0]?.[0][0].function.arguments,
          ).toBe(raw);
          expect(meta.success).toBe(true);
        },
      ),
      runs,
    );
  });
});

describe("ToolService.executeToolsBatch", () => {
  const calls = fc.uniqueArray(ident, { minLength: 1, maxLength: 8 });

  it("keeps input order, turns failures into error messages and fills the summary", async () => {
    await fc.assert(
      fc.asyncProperty(
        calls,
        fc.boolean(),
        fc.integer({ min: 1, max: 4 }),
        fc.nat(),
        async (names, parallel, limit, seed) => {
          const broken = new Set(names.filter((_, i) => (seed >> i) & 1));
          let active = 0;
          let peak = 0;
          const global = fakeExecutor(names);
          global.executeToolCalls.mockImplementation(
            async (tcs: { id: string; function: { name: string } }[]) => {
              active += 1;
              peak = Math.max(peak, active);
              await new Promise((r) => setTimeout(r, 1));
              active -= 1;
              const tc = tcs[0] as { id: string; function: { name: string } };
              if (broken.has(tc.function.name)) throw new Error(`boom ${tc.function.name}`);
              return [{ role: "tool", tool_call_id: tc.id, content: `ok ${tc.function.name}` }];
            },
          );
          const svc = new ToolService({
            toolExecutor: global,
            config: new RunnerConfig({ parallelToolCalls: parallel, maxParallelTools: limit }),
          });
          const summary = new ToolExecutionSummary();
          const results = await svc.executeToolsBatch(
            agentWith(),
            names.map((n, i) => toolCall(n, `id-${i}`)),
            createRunContext(),
            summary,
          );
          expect(results.map((r) => r.tool_call_id)).toEqual(names.map((_, i) => `id-${i}`));
          names.forEach((n, i) => {
            const content = results[i]?.content as string;
            // str(AgentToolError) is OrchestratorError.__str__: code, message, context, cause.
            if (broken.has(n))
              expect(content).toMatch(
                new RegExp(
                  `^Tool execution error: \\[ORCHESTRATOR_ERROR\\] Tool execution failed: boom ${n} \\|`,
                ),
              );
            else expect(content).toBe(`ok ${n}`);
          });
          expect(summary.toolsUsed).toEqual(names);
          expect(summary.errorCount).toBe(broken.size);
          expect(peak).toBeLessThanOrEqual(parallel && names.length > 1 ? limit : 1);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("returns [] for an empty batch", async () => {
    expect(await new ToolService().executeToolsBatch(agentWith(), [], createRunContext())).toEqual(
      [],
    );
  });
});
