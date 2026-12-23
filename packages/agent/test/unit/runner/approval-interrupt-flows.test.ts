// TS-only: AgentRunner.resume end to end: exactly-once answering (twice, concurrently, after an
// early failure, with persisted run state), id reuse after resume, failing/approved/denied tools,
// handler failures with interruptOnDefer, mixed turns, sessions, traces, labels and turn limits.
import { AccessPolicy, PolicyStore } from "@shyftlabs/continuum-core";
import { defineOutputSchema, ValueError } from "@shyftlabs/continuum-llm";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { getTraceStore } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import RedisMock from "ioredis-mock";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MaxTurnsExceededError,
  RunnerConfig,
  RunState,
  RunStateManager,
  type RunStateRedis,
  RunStatus,
  ToolApprovalDecision,
  type ToolApprovalHandler,
} from "../../../src/index.js";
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
import { llmResponse, sessionClient, sessionMetadata, words } from "./runner-fakes.js";

type Dict = Record<string, unknown>;

const approve0 = { call_0: { approved: true } };
const lastTool = (llm: { seen: Dict[][] }, n = 0): Dict =>
  toolMessages(llm.seen[n] as Dict[]).at(-1) as Dict;

afterEach(() => getTraceStore.cacheClear());

describe("a paused state is answered once", () => {
  it("a second resume of the same state throws and the tool ran once", async () => {
    const s = await pause(["once"]);
    await runnerOf(answers()).resume(s.agent, clone(s.state), approve0);
    const again = runnerOf(answers()).resume(s.agent, clone(s.state), approve0);
    await expect(again).rejects.toThrow(ValueError);
    await expect(again).rejects.toThrow(/was already resumed/);
    expect(s.invoked).toEqual([{ text: "once" }]);
  });

  it("concurrent resumes: one runs, the others throw", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (n) => {
        const s = await pause(["race"]);
        const all = await Promise.allSettled(
          Array.from({ length: n }, () => runnerOf(answers()).resume(s.agent, s.state, approve0)),
        );
        expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(s.invoked).toEqual([{ text: "race" }]);
      }),
      { numRuns: 5 },
    );
  });

  it("a failure before any call was answered releases the claim", async () => {
    const s = await pause(["retry"], {}, { sessionId: "s1" });
    const strict = sessionClient({ metadata: null, strict: true });
    const failing = runnerOf(answers(), { sessionClient: strict as never });
    await expect(failing.resume(s.agent, s.state, approve0)).rejects.toThrow(/no such session/);
    expect(s.invoked).toEqual([]);
    const done = await runnerOf(answers()).resume(s.agent, s.state, approve0);
    expect(done.content).toBe("done");
    expect(s.invoked).toEqual([{ text: "retry" }]);
  });

  it("a failure after answering keeps the claim", async () => {
    const s = await pause(["kept"]);
    const llm = scripted(() => {
      throw new Error("llm down");
    });
    await expect(runnerOf(llm).resume(s.agent, s.state, approve0)).rejects.toThrow(/llm down/);
    await expect(runnerOf(answers()).resume(s.agent, s.state, approve0)).rejects.toThrow(
      /already resumed/,
    );
    expect(s.invoked).toEqual([{ text: "kept" }]);
  });
});

describe("persisted run state (persistState)", () => {
  const manager = () =>
    new RunStateManager({ client: new RedisMock() as unknown as RunStateRedis });
  const persisted = (stateManager: RunStateManager) => ({
    stateManager,
    config: new RunnerConfig({ persistState: true }),
  });

  it("pause stores waiting_for_tool, resume marks it completed, a stored non-waiting run refuses", async () => {
    const sm = manager();
    const s = await ops();
    const calls = [callOf("call_0", s.toolName, { text: "p" })];
    const first = await runnerOf(asksThen(calls), persisted(sm)).run(s.agent, "go");
    expect((await sm.load(first.runId as string))?.status).toBe(RunStatus.WAITING_FOR_TOOL);
    await runnerOf(answers(), persisted(sm)).resume(
      s.agent,
      clone(first.runState) as Dict,
      approve0,
    );
    expect((await sm.load(first.runId as string))?.status).toBe(RunStatus.COMPLETED);
    expect(s.invoked).toEqual([{ text: "p" }]);

    // Another process already answered it: this process never claimed the id, the store refuses.
    const other = await pause(["q"]);
    const stored = RunState.fromDict(clone(other.state));
    stored.status = RunStatus.COMPLETED;
    await sm.save(stored);
    await expect(
      runnerOf(answers(), persisted(sm)).resume(other.agent, other.state, approve0),
    ).rejects.toThrow(/already resumed \(stored status 'completed'\)/);
    // The refusal released this process's claim; once the store says waiting again it resumes.
    stored.status = RunStatus.WAITING_FOR_TOOL;
    await sm.save(stored);
    await runnerOf(answers(), persisted(sm)).resume(other.agent, other.state, approve0);
    expect(other.invoked).toEqual([{ text: "q" }]);
  });

  it("a failure before answering marks the stored run waiting again", async () => {
    const sm = manager();
    const s = await pause(["w"], {}, { sessionId: "s1" });
    await sm.save(RunState.fromDict(clone(s.state)));
    const strict = sessionClient({ metadata: null, strict: true });
    const runner = runnerOf(answers(), { ...persisted(sm), sessionClient: strict as never });
    await expect(runner.resume(s.agent, s.state, approve0)).rejects.toThrow(/no such session/);
    expect((await sm.load(s.first.runId as string))?.status).toBe(RunStatus.WAITING_FOR_TOOL);
  });

  it("a store that cannot be updated: claim fails closed; release keeps the run's own error", async () => {
    const s = await pause(["f"], {}, { sessionId: "s1" });
    let failUpdates = true;
    const broken = {
      claimResume: async () => null,
      releaseResume: async () => undefined,
      load: async () => null,
      save: async () => undefined,
      updateStatus: async () => {
        if (failUpdates) throw new Error("redis down");
        return null;
      },
    } as unknown as RunStateManager;
    await expect(
      runnerOf(answers(), persisted(broken)).resume(s.agent, s.state, approve0),
    ).rejects.toThrow(/redis down/);
    expect(s.invoked).toEqual([]);
    // Claim succeeds, the run fails before answering, then marking it waiting again fails too.
    const strict = sessionClient({ metadata: null, strict: true });
    let calls = 0;
    const flaky = {
      ...broken,
      updateStatus: async () => {
        calls += 1;
        if (calls > 1) throw new Error("redis down again");
        return null;
      },
    } as unknown as RunStateManager;
    failUpdates = false;
    const runner = runnerOf(answers(), { ...persisted(flaky), sessionClient: strict as never });
    await expect(runner.resume(s.agent, s.state, approve0)).rejects.toThrow(/no such session/);
    expect(s.invoked).toEqual([]);
  });
});

describe("tool outcomes on resume", () => {
  it("a new call reusing an approved id after resume asks the handler again (no auto-approval)", async () => {
    const s = await pause(["first"]);
    const llm = scripted((n) =>
      n === 0 ? toolCalls([callOf("call_0", s.toolName, { text: "second" })]) : llmResponse("x"),
    );
    const resumed = await runnerOf(llm).resume(s.agent, s.state, approve0);
    expect(s.invoked).toEqual([{ text: "first" }]);
    expect(resumed.interrupted).toBe(true);
    expect(resumed.interruptions[0]?.arguments).toEqual({ text: "second" });
    expect(resumed.runState?.run_id).toBe(resumed.runId);
    expect(resumed.runId).not.toBe(s.first.runId);
    // The second pause resumes too, carrying the original turn's start index.
    expect(resumed.runState?.metadata).toEqual(s.state.metadata);
    await runnerOf(answers()).resume(s.agent, clone(resumed.runState) as Dict, approve0);
    expect(s.invoked).toEqual([{ text: "first" }, { text: "second" }]);
  });

  it("an approved tool that throws gives the model the error and the run goes on", async () => {
    const s = await pause(["boom"], { throwOn: "boom" });
    const llm = answers();
    const done = await runnerOf(llm).resume(s.agent, s.state, approve0);
    expect(done.content).toBe("done");
    expect(String(lastTool(llm).content)).toMatch(/send failed/);
  });

  it("an approved call the tool registry no longer has gets an error, not a crash", async () => {
    const s = await pause(["gone"]);
    const bare = await ops({ agent: { tools: [], mcpServers: [], toolExecutor: null } });
    const llm = answers();
    await runnerOf(llm).resume(bare.agent, s.state, approve0);
    expect(s.invoked).toEqual([]);
    expect(String(lastTool(llm).content)).toMatch(/not available|not found/i);
  });

  it("an approved call a policy denies for the carried-over labels does not run", async () => {
    const s = await pause(["phi"], { config: { toolDataLabels: { "*": new Set(["phi"]) } } });
    const state = clone(s.state);
    expect((state.metadata as Dict).resume).toMatchObject({ data_labels: [] });
    ((state.metadata as Dict).resume as Dict).data_labels = ["phi", 7];
    s.agent.policyStore = new PolicyStore({
      policies: [
        new AccessPolicy({
          name: "no-phi",
          subjects: ["phi"],
          resources: ["tool:*"],
          effect: "deny",
        }),
      ],
    });
    const llm = answers();
    await runnerOf(llm).resume(s.agent, state, approve0);
    expect(s.invoked).toEqual([]);
    expect(String(lastTool(llm).content)).toMatch(/denied|not allowed|no-phi/i);
  });

  it("a denial names the reviewer and reason", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (reviewer, reason) => {
        const s = await pause(["d"]);
        const llm = answers();
        await runnerOf(llm).resume(s.agent, s.state, {
          call_0: { approved: false, reviewer, reason },
        });
        expect(String(lastTool(llm).content)).toBe(
          `APPROVAL DENIED: '${s.toolName}' was not approved by ${reviewer}. ${reason} Inform the user this action needs approval and was not performed.`,
        );
      }),
      { numRuns: 5 },
    );
  });
});

describe("interruptOnDefer with failing handlers", () => {
  const noPause = async (handler: ToolApprovalHandler, timeout?: number) => {
    const s = await ops({ handler, config: timeout ? { approvalTimeout: timeout } : {} });
    const llm = asksThen([callOf("call_0", s.toolName, { text: "h" })]);
    const resp = await runnerOf(llm).run(s.agent, "go");
    expect(resp.interrupted).toBe(false);
    expect(resp.runState).toBeNull();
    expect(resp.content).toBe("done");
    return { s, content: String(lastTool(llm, 1).content) };
  };

  it("a throwing handler denies and does not pause", async () => {
    const { s, content } = await noPause(async () => {
      throw new Error("reviewer service down");
    });
    expect(content).toMatch(/APPROVAL DENIED/);
    expect(s.invoked).toEqual([]);
  });

  it("a handler that answers deferred after the timeout denies and does not pause", async () => {
    const late: ToolApprovalHandler = () =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve(new ToolApprovalDecision({ approved: false, deferred: true })),
          60,
        ),
      );
    const { s, content } = await noPause(late, 0.01);
    expect(content).toMatch(/timed out/);
    await new Promise((r) => setTimeout(r, 80));
    expect(s.invoked).toEqual([]);
  });

  it("a handler returning a non-decision denies and does not pause", async () => {
    const { content } = await noPause(async () => ({ approved: true, deferred: true }) as never);
    expect(content).toMatch(/APPROVAL DENIED/);
  });

  it("a forged approved+deferred decision runs the tool and is not a pause", async () => {
    const forged = Object.create(ToolApprovalDecision.prototype, {
      approved: { value: true },
      deferred: { value: true },
      reviewer: { value: null },
      reason: { value: null },
    }) as ToolApprovalDecision;
    const { s } = await noPause(async () => forged);
    expect(s.invoked).toEqual([{ text: "h" }]);
  });
});

describe("turn shapes", () => {
  it("mixed approved and deferred calls: the approved one ran before the pause, each runs once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(words, { minLength: 2, maxLength: 4 }), async (texts) => {
        const handler: ToolApprovalHandler = async (req) =>
          req.arguments.text === texts[0]
            ? new ToolApprovalDecision({ approved: true })
            : new ToolApprovalDecision({ approved: false, deferred: true });
        const s = await pause(texts, { handler });
        expect(s.invoked).toEqual([{ text: texts[0] }]);
        expect(s.first.interruptions.map((p) => p.id)).toEqual(
          texts.slice(1).map((_, i) => `call_${i + 1}`),
        );
        const decisions = Object.fromEntries(
          s.first.interruptions.map((p) => [p.id, { approved: true }]),
        );
        const llm = answers();
        await runnerOf(llm).resume(s.agent, s.state, decisions);
        expect(s.invoked).toEqual(texts.map((text) => ({ text })));
        expect(toolMessages(llm.seen[0] as Dict[]).map((m) => m.tool_call_id)).toEqual(
          texts.map((_, i) => `call_${i}`),
        );
      }),
      { numRuns: 5 },
    );
  });

  it("calls without ids or with duplicate ids cannot key decisions: no pause, APPROVAL PENDING", async () => {
    for (const ids of [
      ["", "b"],
      ["a", "a"],
    ]) {
      const s = await ops();
      const calls = ids.map((id, i) => callOf(id, s.toolName, { text: `t${i}` }));
      const llm = asksThen(calls);
      const resp = await runnerOf(llm).run(s.agent, "go");
      expect(resp.interrupted).toBe(false);
      expect(String(toolMessages(llm.seen[1] as Dict[])[0]?.content)).toMatch(/PENDING|awaiting/i);
      expect(s.invoked).toEqual([]);
    }
  });

  it("the paused turn's state survives JSON with unicode and large arguments", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string({ unit: "grapheme", maxLength: 200 }),
          fc.string({ minLength: 20_000, maxLength: 30_000 }),
        ),
        async (text) => {
          const s = await pause([text]);
          expect(s.first.interruptions[0]?.arguments).toEqual({ text });
          await runnerOf(answers()).resume(s.agent, JSON.parse(JSON.stringify(s.state)), approve0);
          expect(s.invoked).toEqual([{ text }]);
        },
      ),
      { numRuns: 8 },
    );
  });

  it("paused on the last turn: the approved call runs, then max turns is reached as without a pause", async () => {
    const s = await pause(["last"], { config: { maxTurns: 1 } });
    expect(s.state.turn_count).toBe(1);
    const run = runnerOf(answers()).resume(s.agent, s.state, approve0);
    await expect(run).rejects.toThrow(MaxTurnsExceededError);
    expect(s.invoked).toEqual([{ text: "last" }]);
  });

  it("reasoning mode does not redo the reasoning pass on resume", async () => {
    const s = await ops({ config: { reasoningMode: true } });
    const calls = [callOf("call_0", s.toolName, { text: "r" })];
    // Call 0 is the reasoning pass, call 1 asks for the tool.
    const first = await runnerOf(
      scripted((n) => (n === 1 ? toolCalls(calls) : llmResponse("think"))),
    ).run(s.agent, "go");
    expect(first.interrupted).toBe(true);
    const llm = answers();
    await runnerOf(llm).resume(s.agent, clone(first.runState) as Dict, approve0);
    expect(llm.chat).toHaveBeenCalledTimes(1);
    expect(
      (llm.seen[0] as Dict[]).filter((m) => String(m.content).includes("<reasoning>")),
    ).toHaveLength(1);
  });

  it("structured output is built after resume", async () => {
    const Plan = defineOutputSchema("Plan", z.object({ intent: z.string() }));
    const s = await pause(["so"], { agent: { outputSchema: Plan } });
    const done = await runnerOf(answers('{"intent": "ship"}')).resume(s.agent, s.state, approve0);
    expect(done.structuredOutput).toEqual({ intent: "ship" });
  });

  it("an input schema is checked on the first run only, not on resume", async () => {
    const Order = defineOutputSchema("Order", z.object({ quantity: z.number().int() }));
    const s = await ops({ agent: { inputSchema: Order } });
    const calls = [callOf("call_0", s.toolName, { text: "i" })];
    const first = await runnerOf(asksThen(calls)).run(s.agent, '{"quantity": 2}');
    expect(first.interrupted).toBe(true);
    const done = await runnerOf(answers()).resume(s.agent, clone(first.runState) as Dict, approve0);
    expect(done.content).toBe("done");
    expect(s.invoked).toEqual([{ text: "i" }]);
  });

  it("unknown decision ids are ignored", async () => {
    const s = await pause(["u"]);
    const done = await runnerOf(answers()).resume(s.agent, s.state, {
      ...approve0,
      not_pending: { approved: true },
    });
    expect(done.content).toBe("done");
    expect(s.invoked).toEqual([{ text: "u" }]);
  });

  it("conversation id and labels carry over; malformed labels are dropped", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/), async (conversationId) => {
        const s = await pause(["c"], {}, { conversationId });
        expect((s.state.metadata as Dict).resume).toMatchObject({
          conversation_id: conversationId,
        });
        const contexts: Dict[] = [];
        s.agent.onStart = (_a, o) => void contexts.push(o.context as never);
        ((s.state.metadata as Dict).resume as Dict).data_labels = "pii";
        await runnerOf(answers()).resume(s.agent, s.state, approve0);
        expect(contexts[0]?.conversationId).toBe(conversationId);
        expect([...((contexts[0] as Dict).dataLabels as Set<string>)]).toEqual([]);
      }),
      { numRuns: 3 },
    );
  });
});

describe("sessions and traces", () => {
  it("the session turn is saved exactly once, after the resumed run completes", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (input) => {
        const sc = sessionClient({ metadata: sessionMetadata("u1", "s1") });
        const s = await ops();
        const calls = [callOf("call_0", s.toolName, { text: "x" })];
        const first = await runnerOf(asksThen(calls), { sessionClient: sc as never }).run(
          s.agent,
          input,
          { userId: "u1", sessionId: "s1" },
        );
        expect(first.interrupted).toBe(true);
        expect(sc.addMessage).not.toHaveBeenCalled();
        const historyLoads = sc.getConversationHistory.mock.calls.length;
        await runnerOf(answers("finished"), { sessionClient: sc as never }).resume(
          s.agent,
          clone(first.runState) as Dict,
          approve0,
        );
        // History is not reloaded: the paused transcript already holds it.
        expect(sc.getConversationHistory.mock.calls.length).toBe(historyLoads);
        const saved = sc.addMessage.mock.calls.map((c) => [c[0], c[1].role, c[1].content]);
        expect(saved).toEqual([
          ["s1", "user", input],
          ["s1", "assistant", "finished"],
        ]);
      }),
      { numRuns: 5 },
    );
  });

  it("the resumed run's decision trace names the paused run as parent", async () => {
    overrideSettings({ decisionTraceStore: "memory", decisionTraceEnabled: true });
    getTraceStore.cacheClear();
    const s = await pause(["t"]);
    const done = await runnerOf(answers()).resume(s.agent, s.state, approve0);
    const trace = await getTraceStore().get(done.runId as string);
    expect(trace?.parentRunId).toBe(s.first.runId);
    expect(trace?.steps.some((st) => st.kind === "tool_call")).toBe(true);
  });
});
