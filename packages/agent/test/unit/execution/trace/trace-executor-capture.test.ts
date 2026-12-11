// Ported from tests/unit/agent/trace/test_trace_executor_capture.py @ continuum 2.1.0 (fa2f7de)
// Decision-trace capture wired into the real Executor loop, driven by a scripted LLM: LLM and tool
// steps, fork checkpoints (taken before the turn's own answer, deep-copied), the agent stack stamped
// per step, and no recorder being a no-op. Answers, tool names and stacks are generated.
import { StepKind, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentResponse,
  BaseAgent,
  Executor,
  Handoff,
  HandoffResult,
  ResponseStatus,
  RunContext,
  RunState,
} from "../../../../src/index.js";
import { FakeToolCall, resp, runLoop, runs, scriptedLlm, words } from "../executor-fakes.js";

const toolName = fc.stringMatching(/^[a-z][a-z_]{0,12}$/);
const agentNames = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z-]{0,8}$/), {
  minLength: 1,
  maxLength: 4,
});

const supportAgent = () =>
  new BaseAgent({ name: "support_agent", instructions: "help", config: new AgentConfig() });

function context(runId = "run_x", checkpoint = false): RunContext {
  const ctx = new RunContext({ runId, sessionId: null });
  ctx.recorder = new TraceRecorder(runId, "support_agent", "Is my order delayed?", { checkpoint });
  return ctx;
}

const recorderOf = (ctx: RunContext) => ctx.recorder as TraceRecorder;
const run = (llm: ReturnType<typeof scriptedLlm>, ctx: RunContext, extra = {}) =>
  runLoop(llm, supportAgent(), { context: ctx, state: new RunState({ runId: "run_x" }), ...extra });

/** One executor run on a single (caller-owned) message, answered "hi". */
const sendOne = (ctx: RunContext, msg: Record<string, unknown>) =>
  new Executor({ llmClient: scriptedLlm(resp("hi")) }).executeLoop(
    supportAgent(),
    [msg],
    ctx,
    new RunState({ runId: ctx.runId }),
  );

/** A tool handler answering the one call with `content`. */
const toolHandler = (id: string, content: string) => ({
  executeToolsBatch: vi.fn(async () => [{ role: "tool", tool_call_id: id, content }]),
});

describe("test_trace_executor_capture", () => {
  it("test_captures_single_llm_final_answer", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (answer) => {
        const ctx = context();
        const out = await run(scriptedLlm(resp(answer, { prompt: 10, completion: 5 })), ctx);
        expect(out.content).toBe(answer);
        const steps = recorderOf(ctx).trace.steps;
        expect(steps).toHaveLength(1);
        expect(steps[0]?.kind).toBe(StepKind.LLM_CALL);
        expect(steps[0]?.decision).toBe("final_answer");
        expect(steps[0]?.totalTokens).toBe(15);
      }),
      runs,
    );
  });

  it("test_checkpoint_captures_messages_for_fork", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (q) => {
        const ctx = context("run_cp", true);
        await sendOne(ctx, { role: "user", content: q });
        const snap = recorderOf(ctx).trace.steps[0]?.messagesSnapshot;
        expect(snap).not.toBeNull();
        expect(snap?.some((m) => m.role === "user" && m.content === q)).toBe(true);
      }),
      runs,
    );
  });

  it("test_no_checkpoint_leaves_snapshot_empty", async () => {
    const ctx = context();
    await run(scriptedLlm(resp("hi")), ctx);
    expect(recorderOf(ctx).trace.steps[0]?.messagesSnapshot).toBeNull();
  });

  it("test_captures_tool_call_then_answer", async () => {
    await fc.assert(
      fc.asyncProperty(toolName, fc.nat(), words, async (name, orderId, result) => {
        const tc = new FakeToolCall("c1", name, JSON.stringify({ order_id: orderId }));
        const llm = scriptedLlm(resp("", { toolCalls: [tc] }), resp("No, ships tomorrow."));
        const ctx = context();
        await run(llm, ctx, { toolHandler: toolHandler("c1", result) });
        const steps = recorderOf(ctx).trace.steps;
        expect(steps.map((s) => s.kind)).toEqual([
          StepKind.LLM_CALL,
          StepKind.TOOL_CALL,
          StepKind.LLM_CALL,
        ]);
        expect(steps[1]?.input).toEqual({ tool: name, args: { order_id: orderId } });
        expect(steps[1]?.output).toBe(result);
        // The tool step nests under turn 1's LLM decision.
        expect(steps[1]?.parentId).toBe(steps[0]?.stepId);
      }),
      runs,
    );
  });

  it("test_checkpoint_snapshot_excludes_turns_own_assistant", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (answer) => {
        const tc = new FakeToolCall("c1", "lookup_order", '{"order_id": 123}');
        const llm = scriptedLlm(resp("", { toolCalls: [tc] }), resp(answer));
        const ctx = context("run_cp2", true);
        await run(llm, ctx, { toolHandler: toolHandler("c1", '{"status": "shipped"}') });
        const llmSteps = recorderOf(ctx).trace.steps.filter((s) => s.kind === StepKind.LLM_CALL);
        const snap = llmSteps.at(-1)?.messagesSnapshot;
        expect(snap).not.toBeNull();
        expect(snap?.at(-1)?.role).toBe("tool"); // the resume point, NOT the assistant answer
        expect(snap?.every((m) => m.content !== answer)).toBe(true);
      }),
      runs,
    );
  });

  it("test_agent_stack_stamped_on_steps", async () => {
    await fc.assert(
      fc.asyncProperty(agentNames, async (stack) => {
        const ctx = context();
        const rs = new RunState({ runId: "run_x" });
        rs.agentStack = [...stack];
        await runLoop(scriptedLlm(resp("ok")), supportAgent(), { context: ctx, state: rs });
        expect(recorderOf(ctx).trace.steps[0]?.agentStack).toEqual(stack);
      }),
      runs,
    );
  });

  it("test_return_to_parent_restores_parent_stack", async () => {
    const agentA = new BaseAgent({
      name: "agent-a",
      instructions: "a",
      handoffs: [
        new Handoff({ targetAgent: "agent-b", description: "go to b", returnToParent: true }),
      ],
      config: new AgentConfig(),
      memoryConfig: new AgentMemoryConfig(),
    });
    const handoffTc = new FakeToolCall("h1", "handoff_to_agent-b", '{"reason": "need b"}');
    const llm = scriptedLlm(resp("", { toolCalls: [handoffTc] }), resp("Final answer from A."));
    // Simulates entering B: pushes B onto the stack and returns success; the executor pops B.
    const stub = {
      executeHandoff: async (agent: BaseAgent, target: string, ...rest: unknown[]) => {
        (rest[3] as RunState).pushAgent(target);
        return new HandoffResult({
          handoffId: "h1",
          fromAgent: agent.name,
          toAgent: target,
          success: true,
          response: new AgentResponse({
            content: "B result",
            agentName: target,
            status: ResponseStatus.SUCCESS,
          }),
        });
      },
    };
    const ctx = new RunContext({ runId: "run_rtp" });
    ctx.recorder = new TraceRecorder("run_rtp", "agent-a", "q");
    const rs = new RunState({ runId: "run_rtp" });
    rs.pushAgent("agent-a");
    await runLoop(llm, agentA, { context: ctx, state: rs, handoff: stub });
    const final = recorderOf(ctx)
      .trace.steps.filter((s) => s.kind === StepKind.LLM_CALL)
      .at(-1);
    expect(final?.agentStack).toEqual(["agent-a"]);
  });

  it("test_checkpoint_snapshot_is_deep_copied", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(words, { minLength: 2, maxLength: 2 }),
        async ([orig, mut]) => {
          const ctx = context("run_dc", true);
          const userMsg = { role: "user", content: orig as string };
          await sendOne(ctx, userMsg);
          userMsg.content = mut as string; // mutate the original dict in place
          const snap = recorderOf(ctx).trace.steps[0]?.messagesSnapshot;
          expect(snap?.some((m) => m.content === orig)).toBe(true);
          expect(snap?.every((m) => m.content !== mut)).toBe(true);
        },
      ),
      runs,
    );
  });

  it("test_no_recorder_is_a_noop", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (answer) => {
        const ctx = new RunContext({ runId: "run_y" });
        const out = await run(scriptedLlm(resp(answer)), ctx);
        expect(out.content).toBe(answer);
        expect(ctx.recorder).toBeNull();
      }),
      runs,
    );
  });
});
