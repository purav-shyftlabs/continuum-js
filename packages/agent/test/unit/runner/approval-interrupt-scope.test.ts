// TS-only: where a deferral may pause a run. Only a top-level run() or runStream() pauses (the
// stream: approval-interrupt-stream.test.ts): handoff targets, workflow steps and runs given a
// context keep APPROVAL PENDING, as does runStream without interruptOnDefer. A
// handoff asked for in the paused turn is answered, not run. Plus the module-level helpers.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  allowInterrupts,
  approvalForCall,
  hasDeferred,
  takeDeferred,
} from "../../../src/approval-interrupt.js";
import {
  BaseAgent,
  createRunContext,
  createSequentialAgent,
  EventType,
  Handoff,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "../../../src/index.js";
import { answerPausedCalls, claimRun, planResume } from "../../../src/runner/resume.js";
import {
  answers,
  asksThen,
  callOf,
  clone,
  ops,
  pause,
  runnerOf,
  scripted,
  toolCalls,
  toolMessages,
} from "./approval-interrupt-fakes.js";
import { llmResponse, makeRunner } from "./runner-fakes.js";
import { scriptedStream } from "./stream-fakes.js";

type Dict = Record<string, unknown>;

const PENDING = /PENDING|awaiting/i;

describe("only a top-level run pauses", () => {
  it("a handoff asked for in the paused turn is answered, not run, and the state resumes", async () => {
    const billing = new BaseAgent({ name: "billing", instructions: "Bill." });
    const s = await ops({
      agent: { handoffs: [new Handoff({ targetAgent: "billing", description: "Billing" })] },
    });
    const calls = [
      callOf("call_0", s.toolName, { text: "h" }),
      callOf("call_h", "handoff_to_billing", { reason: "r" }),
    ];
    const runner = runnerOf(asksThen(calls));
    runner.registerAgent(billing);
    const first = await runner.run(s.agent, "go");
    expect(first.interrupted).toBe(true);
    expect(first.agentsUsed).toEqual(["ops-agent"]);
    const handoffAnswer = toolMessages(first.runState?.messages as Dict[]);
    expect(handoffAnswer).toEqual([
      {
        role: "tool",
        tool_call_id: "call_h",
        content:
          "Handoff to 'billing' was not performed: the run paused for approval. Request it again if still needed.",
      },
    ]);
    const llm = answers();
    await runnerOf(llm).resume(s.agent, clone(first.runState) as Dict, {
      call_0: { approved: true },
    });
    expect(toolMessages(llm.seen[0] as Dict[]).map((m) => m.tool_call_id)).toEqual([
      "call_h",
      "call_0",
    ]);
    expect(s.invoked).toEqual([{ text: "h" }]);
  });

  it("a deferral inside a handoff target tells the model APPROVAL PENDING", async () => {
    const target = await ops();
    const root = new BaseAgent({
      name: "root",
      instructions: "Route.",
      handoffs: [new Handoff({ targetAgent: "ops-agent", description: "Ops" })],
    });
    const llm = scripted((n) => {
      if (n === 0) return toolCalls([callOf("h1", "handoff_to_ops-agent", { reason: "r" })]);
      if (n === 1) return toolCalls([callOf("call_0", target.toolName, { text: "t" })]);
      return llmResponse("done");
    });
    const runner = runnerOf(llm);
    runner.registerAgent(target.agent);
    const resp = await runner.run(root, "go");
    expect(resp.interrupted).toBe(false);
    expect(resp.runState).toBeNull();
    expect(String(toolMessages(llm.seen[2] as Dict[]).at(-1)?.content)).toMatch(PENDING);
    expect(target.invoked).toEqual([]);
  });

  it("runStream without interruptOnDefer keeps APPROVAL PENDING", async () => {
    const s = await ops({ interruptOnDefer: false });
    const chatStream = scriptedStream(
      [{ tool_calls: [callOf("call_0", s.toolName, { text: "s" })] }],
      [{ content: "done" }],
    );
    const runner = makeRunner({ llmClient: { chat: answers().chat, chatStream } as never });
    const results: string[] = [];
    for await (const ev of runner.runStream(s.agent, "go")) {
      if (ev.type === EventType.TOOL_CALL_END) results.push(String(ev.data.result));
    }
    expect(results).toHaveLength(1);
    expect(results[0]).toMatch(PENDING);
    expect(s.invoked).toEqual([]);
  });

  it("a workflow step and a run given a context keep APPROVAL PENDING", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (asWorkflow) => {
        const s = await ops();
        const llm = asksThen([callOf("call_0", s.toolName, { text: "w" })]);
        const runner = runnerOf(llm);
        const resp = asWorkflow
          ? await runner.run(createSequentialAgent("pipe", [s.agent]), "go")
          : await runner.run(s.agent, "go", { context: createRunContext({ maxTurns: 5 }) });
        expect(resp.interrupted).toBe(false);
        expect(String(toolMessages(llm.seen[1] as Dict[]).at(-1)?.content)).toMatch(PENDING);
        expect(s.invoked).toEqual([]);
      }),
      { numRuns: 4 },
    );
  });
});

describe("module helpers", () => {
  it("answerPausedCalls without a tool handler answers approved calls with an error", async () => {
    const s = await pause(["n"]);
    const plan = planResume(s.agent, s.state, { call_0: { approved: true } });
    const out = await answerPausedCalls(null, s.agent, plan);
    expect(out).toEqual([
      {
        role: "tool",
        tool_call_id: "call_0",
        content: `Error: Tool '${s.toolName}' not available`,
      },
    ]);
    expect(plan.answered).toBe(true);
    expect(s.invoked).toEqual([]);
  });

  it("the in-process claim set is capped: the oldest claim is dropped", async () => {
    const plan = (runId: string) => ({ paused: { runId } }) as never;
    await claimRun(plan("cap-0"), null);
    await expect(claimRun(plan("cap-0"), null)).rejects.toThrow(/already resumed/);
    for (let i = 1; i <= 10_000; i += 1) await claimRun(plan(`cap-${i}`), null);
    await claimRun(plan("cap-0"), null);
    await expect(claimRun(plan("cap-10000"), null)).rejects.toThrow(/already resumed/);
  });

  it("a deferral is noted only for a live gate; takeDeferred drains once", async () => {
    const s = await ops();
    const ctx = createRunContext({});
    expect(takeDeferred(ctx)).toEqual([]);
    expect(hasDeferred(ctx)).toBe(false);
    allowInterrupts(ctx);
    const settings = approvalForCall(s.agent, ctx, "id-1");
    const request = new ToolApprovalRequest({
      toolName: s.toolName,
      arguments: { text: "a" },
      agentName: "ops-agent",
    });
    const handler = settings?.handler as NonNullable<NonNullable<typeof settings>["handler"]>;
    // Called without a signal (the gate always passes one) it still notes the deferral.
    expect((await handler(request)).deferred).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    await handler(request, aborted.signal);
    expect(hasDeferred(ctx)).toBe(true);
    expect(takeDeferred(ctx)).toEqual([
      { id: "id-1", toolName: s.toolName, arguments: { text: "a" } },
    ]);
    expect(takeDeferred(ctx)).toEqual([]);
    expect(hasDeferred(ctx)).toBe(false);
    // No approval configured: no settings at all.
    expect(approvalForCall(new BaseAgent({ name: "p", instructions: "x" }), ctx, "id")).toBeNull();
    // A run that may not pause gets the agent's own settings.
    const own = approvalForCall(s.agent, createRunContext({}), "id");
    expect(own?.handler).toBe(s.agent.config.approvalHandler);
    expect(new ToolApprovalDecision({ approved: false }).deferred).toBe(false);
  });
});
