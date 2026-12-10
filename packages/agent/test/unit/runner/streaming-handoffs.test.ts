// Ported from tests/unit/test_streaming_handoffs.py @ continuum 2.1.0 (fa2f7de)
// The handoff branch inside runStream: no HandoffExecutor or a failed handoff ends the stream with
// HANDOFF_END success=false (no RUN_ERROR, no further content); a successful handoff emits
// HANDOFF_END, HANDOFF_RETURN and CONTENT_COMPLETE in order. Targets and contents are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentResponse,
  BaseAgent,
  EventType,
  generateHandoffId,
  generateRunId,
  HANDOFF_TOOL_PREFIX,
  HandoffResult,
  ResponseStatus,
  RunContext,
} from "../../../src/index.js";
import { agentName, runs, words } from "./runner-fakes.js";
import { collect, scriptedStream, streamRunner, toolCall, types } from "./stream-fakes.js";

/** An agent that reports `target`'s handoff tool as a handoff (Python `_make_agent`). */
function sourceAgent(target: string): BaseAgent {
  const agent = new BaseAgent({ name: "source-agent", instructions: "x", model: "gpt-4o-mini" });
  vi.spyOn(agent, "getToolsForLlm").mockReturnValue([]);
  vi.spyOn(agent, "isHandoffToolCall").mockImplementation((name: string) =>
    name === `${HANDOFF_TOOL_PREFIX}${target}` ? [true, target] : [false, null],
  );
  return agent;
}

const handoffResult = (target: string, success: boolean, o: { error?: string; content?: string }) =>
  new HandoffResult({
    handoffId: generateHandoffId(),
    fromAgent: "source-agent",
    toAgent: target,
    success,
    error: o.error ?? null,
    response:
      o.content === undefined
        ? null
        : new AgentResponse({
            content: o.content,
            runId: generateRunId(),
            agentName: target,
            status: ResponseStatus.SUCCESS,
          }),
  });

/** Run a stream whose first LLM turn calls `target`'s handoff tool. */
async function runHandoff(target: string, handoffExecutor: unknown) {
  const { runner } = streamRunner({
    context: new RunContext({ runId: "run-test", maxTurns: 5 }),
    handoffExecutor,
    chatStream: scriptedStream([
      { tool_calls: [toolCall("tc-handoff-1", `${HANDOFF_TOOL_PREFIX}${target}`)] },
    ]),
  });
  return collect(runner.runStream(sourceAgent(target), "hello"));
}

const executorReturning = (result: HandoffResult) => ({
  executeHandoff: vi.fn(async () => result),
});

describe("TestStreamingHandoffNoExecutor", () => {
  it("test_yields_handoff_end_with_failure_when_no_executor", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, async (target) => {
        const events = await runHandoff(target, null);
        expect(types(events)).toContain(EventType.HANDOFF_START);
        const end = events.find((e) => e.type === EventType.HANDOFF_END);
        expect(end?.data.success).toBe(false);
        expect(end?.data.error).toBe("HandoffExecutor not available in streaming mode");
      }),
      runs,
    );
  });

  it("test_stream_ends_after_handoff_failure_no_executor", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, async (target) => {
        const t = types(await runHandoff(target, null));
        expect(t).not.toContain(EventType.RUN_ERROR);
        expect(t.at(-1)).toBe(EventType.RUN_END);
      }),
      runs,
    );
  });
});

describe("TestStreamingHandoffExecutorFails", () => {
  it("test_yields_handoff_end_with_error_on_executor_failure", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, async (target, error) => {
        const events = await runHandoff(
          target,
          executorReturning(handoffResult(target, false, { error })),
        );
        const end = events.find((e) => e.type === EventType.HANDOFF_END);
        expect(end?.data.success).toBe(false);
        expect(end?.data.error).toBe(error);
      }),
      runs,
    );
  });

  it("test_stream_ends_after_executor_failure", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, async (target, error) => {
        const t = types(
          await runHandoff(target, executorReturning(handoffResult(target, false, { error }))),
        );
        expect(t).not.toContain(EventType.CONTENT_COMPLETE);
        expect(t).not.toContain(EventType.RUN_ERROR);
        // A failed handoff stops the stream: no AGENT_END, RUN_END last.
        expect(t).not.toContain(EventType.AGENT_END);
        expect(t.at(-1)).toBe(EventType.RUN_END);
      }),
      runs,
    );
  });
});

describe("TestStreamingHandoffSuccess", () => {
  const succeed = (target: string, content: string) =>
    executorReturning(handoffResult(target, true, { content }));

  it("test_yields_handoff_end_with_success_true", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, async (target, content) => {
        const events = await runHandoff(target, succeed(target, content));
        expect(events.find((e) => e.type === EventType.HANDOFF_END)?.data.success).toBe(true);
      }),
      runs,
    );
  });

  it("test_yields_handoff_return_event_with_content", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, async (target, content) => {
        const events = await runHandoff(target, succeed(target, content));
        const ret = events.find((e) => e.type === EventType.HANDOFF_RETURN);
        expect(ret?.data).toEqual({ target, content });
      }),
      runs,
    );
  });

  it("test_yields_content_complete_with_target_response", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, async (target, content) => {
        const events = await runHandoff(target, succeed(target, content));
        const complete = events.find((e) => e.type === EventType.CONTENT_COMPLETE);
        expect(complete?.data.content).toBe(content);
      }),
      runs,
    );
  });

  it("test_event_order_on_success", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, async (target, content) => {
        const t = types(await runHandoff(target, succeed(target, content)));
        const hs = t.indexOf(EventType.HANDOFF_START);
        const he = t.indexOf(EventType.HANDOFF_END);
        const hr = t.indexOf(EventType.HANDOFF_RETURN);
        const cc = t.indexOf(EventType.CONTENT_COMPLETE);
        expect(hs).toBeGreaterThanOrEqual(0);
        expect(hs < he && he < hr && hr <= cc).toBe(true);
      }),
      runs,
    );
  });
});
