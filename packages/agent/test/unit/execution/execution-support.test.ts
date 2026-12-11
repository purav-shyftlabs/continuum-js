// TS-only: trace capture, ToolHandler and RunLifecycle invariants not covered by a Python test
// (spec 01 §3.13, trace_capture.py). Messages, tool calls and results are generated.
import {
  forkTraceContext,
  getCurrentTraceId,
  setTraceContext,
} from "@shyftlabs/continuum-observability";
import { TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RunLifecycle } from "../../../src/execution/run-lifecycle.js";
import { ToolHandler } from "../../../src/execution/tool-handler.js";
import {
  captureSnapshot,
  latestStepPayload,
  recordLlmTurn,
  recordToolSteps,
} from "../../../src/execution/trace-capture.js";
import { AgentResponse, BaseAgent, ResponseStatus, type ToolService } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { runs, words } from "./fakes.js";

const message = fc.record({ role: fc.constantFrom("user", "assistant", "system"), content: words });

describe("trace capture", () => {
  it("snapshots are deep copies, and null without a checkpointing recorder", () => {
    fc.assert(
      fc.property(fc.array(message, { maxLength: 5 }), (messages) => {
        const rec = new TraceRecorder("run_1", "a", "q", { checkpoint: true });
        const before = structuredClone(messages);
        const snap = captureSnapshot(rec, messages);
        for (const m of messages) m.content = `${m.content}!`; // a later in-place edit
        expect(snap).toEqual(before);
        expect(captureSnapshot(null, messages)).toBeNull();
        expect(captureSnapshot(new TraceRecorder("run_1", "a", "q"), messages)).toBeNull();
      }),
      runs,
    );
  });

  it("records the turn and pairs each tool call with its result by id", () => {
    fc.assert(
      fc.property(fc.uniqueArray(words, { minLength: 1, maxLength: 4 }), (outputs) => {
        const rec = new TraceRecorder("run_1", "a", "q");
        expect(
          recordLlmTurn(null, "a", 1, {
            content: "x",
            hasToolCalls: true,
            usage: null,
            snapshot: null,
            agentStack: null,
          }),
        ).toBeNull();
        const parent = recordLlmTurn(rec, "a", 1, {
          content: null,
          hasToolCalls: true,
          usage: null,
          snapshot: null,
          agentStack: ["a"],
        });
        expect(latestStepPayload(rec)).toMatchObject({
          step_id: parent,
          decision: "tool_call",
          output_preview: null,
          forkable: false,
          agent_stack: ["a"],
        });
        const calls = outputs.map((_, i) => ({
          id: `c${i}`,
          function: { name: `t${i}`, arguments: '{"k": 1}' },
        }));
        const results = outputs.map((content, i) => ({ tool_call_id: `c${i}`, content })).reverse();
        recordToolSteps(rec, "a", 1, calls, results, parent);
        const steps = rec.trace.steps.slice(1);
        expect(steps.map((s) => s.output)).toEqual(outputs);
        expect(steps.every((s) => s.parentId === parent)).toBe(true);
        expect(steps.map((s) => s.input)).toEqual(
          calls.map((c) => ({ tool: c.function.name, args: { k: 1 } })),
        );
      }),
      runs,
    );
  });
});

describe("ToolHandler", () => {
  it("delegates to ToolService and refuses without one", async () => {
    const agent = new BaseAgent({ name: "a", instructions: "t" });
    const ctx = createRunContext();
    await expect(new ToolHandler().executeToolCall(agent, {} as never, ctx)).rejects.toThrow(
      "ToolService not provided to ToolHandler",
    );
    const service = {
      executeToolCall: vi.fn(async () => [{ role: "tool" }, {}]),
      executeToolsBatch: vi.fn(async (..._args: unknown[]) => []),
    };
    const handler = new ToolHandler(service as unknown as ToolService);
    await handler.executeToolsBatch(agent, [], ctx);
    expect(service.executeToolsBatch.mock.calls[0]?.[3]).toBeTruthy(); // a fresh summary
  });
});

describe("RunLifecycle", () => {
  it("reuses an ambient trace without owning it, and leaves it to its owner", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uuid(), (traceId) =>
        forkTraceContext(async () => {
          setTraceContext({ trace_id: traceId });
          const agent = new BaseAgent({ name: "a", instructions: "t" });
          const ctx = createRunContext();
          const lifecycle = new RunLifecycle();
          expect(await lifecycle.startTrace(agent, ctx, null, "q")).toBe(false);
          expect(ctx.traceId).toBe(traceId);
          const response = new AgentResponse({ content: "x", status: ResponseStatus.SUCCESS });
          await lifecycle.endTrace(agent, ctx, response, false);
          await lifecycle.reportError(agent, ctx, new Error("boom"), null, false);
          expect(getCurrentTraceId()).toBe(traceId);
        }),
      ),
      runs,
    );
  });

  it("the owner reports the final output and the error on its trace", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (content, error) => {
        const trace = { update: vi.fn() };
        const agent = new BaseAgent({ name: "a", instructions: "t" });
        const ctx = createRunContext();
        ctx.langfuseTrace = trace;
        const lifecycle = new RunLifecycle();
        const response = new AgentResponse({ content, status: ResponseStatus.SUCCESS });
        await lifecycle.endTrace(agent, ctx, response, true);
        expect(trace.update.mock.calls[0]?.[0]).toMatchObject({
          output: { response: content, status: "success" },
          metadata: { run_id: ctx.runId, agent_name: "a", status: "success" },
        });
        await lifecycle.reportError(agent, ctx, new Error(error), null, true);
        expect(trace.update.mock.calls[1]?.[0]).toEqual({
          output: { error },
          level: "ERROR",
          statusMessage: error,
        });
      }),
      runs,
    );
  });
});
