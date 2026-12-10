// Ported from tests/unit/agent/test_tool_attention_gate.py @ continuum 2.1.0 (fa2f7de)
// The tool-attention hallucination gate in ToolService: a promoted tool executes; an unpromoted one
// gets a structured error without reaching any executor (agent or global); no promoted set (or no
// metadata) leaves the gate inactive. Tool names and promoted sets are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RunContext, ToolService } from "../../src/index.js";
import { agentWith, fakeExecutor, ident, runs, toolCall } from "./services-fakes.js";

const context = (metadata: Record<string, unknown> | null): RunContext => {
  const ctx = new RunContext({ runId: "run-123", traceId: "trace-123" });
  ctx.metadata = metadata as Record<string, unknown>;
  return ctx;
};
const promotedSet = fc.uniqueArray(ident, { minLength: 1, maxLength: 5 });

describe("TestGateAllowsPromotedTool", () => {
  it("test_promoted_tool_reaches_executor", async () => {
    await fc.assert(
      fc.asyncProperty(promotedSet, fc.nat(), async (promoted, k) => {
        const name = promoted[k % promoted.length] as string;
        const executor = fakeExecutor([]);
        const agent = agentWith({}, executor);
        const [result, meta] = await new ToolService().executeToolCall(
          agent,
          toolCall(name, "call_abc"),
          context({ promoted_tools: new Set(promoted) }),
        );
        expect(executor.executeToolCalls).toHaveBeenCalledOnce();
        expect(result.role).toBe("tool");
        expect(meta.success).toBe(true);
      }),
      runs,
    );
  });

  it("test_all_tools_allowed_when_no_promoted_set", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (name) => {
        const executor = fakeExecutor([]);
        const [result] = await new ToolService().executeToolCall(
          agentWith({}, executor),
          toolCall(name),
          context({}),
        );
        expect(executor.executeToolCalls).toHaveBeenCalledOnce();
        expect(result.role).toBe("tool");
      }),
      runs,
    );
  });

  it("test_gate_inactive_when_metadata_is_none", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (name) => {
        const executor = fakeExecutor([]);
        await new ToolService().executeToolCall(
          agentWith({}, executor),
          toolCall(name),
          context(null),
        );
        expect(executor.executeToolCalls).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });
});

describe("TestGateBlocksUnpromotedTool", () => {
  const outside = (promoted: string[]) => ident.filter((n) => !promoted.includes(n));

  it("test_unpromoted_tool_is_blocked", async () => {
    await fc.assert(
      fc.asyncProperty(
        promotedSet.chain((p) => fc.tuple(fc.constant(p), outside(p), ident)),
        async ([promoted, name, id]) => {
          const executor = fakeExecutor([]);
          const [result] = await new ToolService().executeToolCall(
            agentWith({}, executor),
            toolCall(name, id),
            context({ promoted_tools: new Set(promoted) }),
          );
          expect(executor.executeToolCalls).not.toHaveBeenCalled();
          expect(result.role).toBe("tool");
          expect(result.tool_call_id).toBe(id);
          const body = JSON.parse(result.content as string);
          expect(body.error).toBe("tool_not_available");
          expect(body.message).toContain(name);
          for (const p of promoted) expect(body.available).toContain(p);
        },
      ),
      runs,
    );
  });

  it("test_gate_error_metadata_marks_failure", async () => {
    await fc.assert(
      fc.asyncProperty(
        promotedSet.chain((p) => fc.tuple(fc.constant(p), outside(p))),
        async ([promoted, name]) => {
          const [, meta] = await new ToolService().executeToolCall(
            agentWith({}, fakeExecutor([])),
            toolCall(name),
            context({ promoted_tools: new Set(promoted) }),
          );
          expect(meta).toEqual({
            tool_name: name,
            latency_ms: 0,
            server_name: null,
            success: false,
            error: "tool_not_in_promoted_set",
          });
        },
      ),
      runs,
    );
  });

  it("test_available_list_is_sorted", async () => {
    await fc.assert(
      fc.asyncProperty(
        promotedSet.chain((p) => fc.tuple(fc.constant(p), outside(p))),
        async ([promoted, name]) => {
          const [result] = await new ToolService().executeToolCall(
            agentWith({}, fakeExecutor([])),
            toolCall(name),
            context({ promoted_tools: new Set(promoted) }),
          );
          // Python's json.dumps separators, byte for byte.
          expect(result.content).toBe(
            `{"error": "tool_not_available", "message": "Tool '${name}' is not available for this turn.", "available": [${[
              ...promoted,
            ]
              .sort()
              .map((p) => `"${p}"`)
              .join(", ")}]}`,
          );
        },
      ),
      runs,
    );
  });

  it("test_empty_promoted_set_blocks_all_tools", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (name) => {
        const [result, meta] = await new ToolService().executeToolCall(
          agentWith({}, fakeExecutor([])),
          toolCall(name),
          context({ promoted_tools: new Set() }),
        );
        const body = JSON.parse(result.content as string);
        expect(body.error).toBe("tool_not_available");
        expect(body.available).toEqual([]);
        expect(meta.success).toBe(false);
      }),
      runs,
    );
  });

  /** Gate blocks the tool even when the agent has no executor but a global executor exists. */
  it("test_gate_fires_before_global_executor_fallback", async () => {
    await fc.assert(
      fc.asyncProperty(
        promotedSet.chain((p) => fc.tuple(fc.constant(p), outside(p))),
        async ([promoted, name]) => {
          const global = fakeExecutor([]);
          const [result, meta] = await new ToolService({ toolExecutor: global }).executeToolCall(
            agentWith(),
            toolCall(name),
            context({ promoted_tools: new Set(promoted) }),
          );
          expect(global.executeToolCalls).not.toHaveBeenCalled();
          expect(JSON.parse(result.content as string).error).toBe("tool_not_available");
          expect(meta.success).toBe(false);
        },
      ),
      runs,
    );
  });
});
