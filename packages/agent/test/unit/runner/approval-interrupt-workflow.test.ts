// TS-only: a deferral at a step of a top-level Sequential workflow ends the workflow paused; resume
// continues that step, then runs the remaining steps (the earlier ones are not re-run). Nested and
// non-Sequential workflows, and runs given a context, keep APPROVAL PENDING.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  allowInterrupts,
  approvalForCall,
  inheritInterrupts,
  shareTaintUp,
  withoutInterrupts,
} from "../../../src/approval-interrupt.js";
import {
  type AgentEvent,
  BaseAgent,
  createLoopAgent,
  createParallelAgent,
  createRunContext,
  createSequentialAgent,
  EventType,
  RunnerConfig,
  TerminationType,
} from "../../../src/index.js";
import { planResume } from "../../../src/runner/resume.js";
import { setStepResume, takeStepResume } from "../../../src/runner/resume-nested.js";
import {
  callOf,
  clone,
  type Ops,
  ops,
  pause,
  runnerOf,
  scripted,
  toolCalls,
  toolMessages,
} from "./approval-interrupt-fakes.js";
import { llmResponse, makeRunner } from "./runner-fakes.js";
import { collect, scriptedStream } from "./stream-fakes.js";

type Dict = Record<string, unknown>;

const PENDING = /PENDING|awaiting/i;
const loopOnce = {
  terminationType: TerminationType.OUTPUT_MATCH,
  terminationPattern: ".",
  maxIterations: 1,
};

interface Pipe {
  s: Ops;
  agents: BaseAgent[];
  pipe: ReturnType<typeof createSequentialAgent>;
}

/** `n` steps; step `k` is the ops agent (its `send` call defers), the others plain `s<i>`. */
async function pipeOf(n: number, k: number, passFullHistory = false): Promise<Pipe> {
  const s = await ops();
  const agents = Array.from({ length: n }, (_, i) =>
    i === k ? s.agent : new BaseAgent({ name: `s${i}`, instructions: "Step." }),
  );
  return { s, agents, pipe: createSequentialAgent("pipe", agents, { passFullHistory }) };
}

/** Steps before `k` answer `out-<i>`, step `k` asks for `send({ text: "w" })`. */
const firstLlm = (p: Pipe, k: number) =>
  scripted((n) =>
    n < k ? llmResponse(`out-${n}`) : toolCalls([callOf("call_0", p.s.toolName, { text: "w" })]),
  );

const meta = (state: Dict): Dict => (state.metadata as Dict).workflow as Dict;
const lastUser = (msgs: Dict[]): string =>
  String(msgs.filter((m) => m.role === "user").at(-1)?.content);

describe("a Sequential step pauses the workflow", () => {
  it("resume continues the paused step k of n, then runs the remaining steps", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }).chain((n) => fc.tuple(fc.constant(n), fc.nat(n - 1))),
        fc.boolean(),
        fc.boolean(),
        async ([n, k], approved, full) => {
          const p = await pipeOf(n, k, full);
          const first = await runnerOf(firstLlm(p, k)).run(p.pipe, "go");
          expect(first.interrupted).toBe(true);
          expect(first.agentName).toBe("ops-agent");
          const state = clone(first.runState) as Dict;
          expect(meta(state)).toEqual({
            agent: "pipe",
            step: k,
            input: "go",
            responses: Array.from({ length: k }, (_, i) => ({
              agent: `s${i}`,
              content: `out-${i}`,
            })),
          });
          expect(p.s.invoked).toEqual([]);

          const llm = scripted((j) => llmResponse(`r-${j}`));
          const resumed = await runnerOf(llm).resume(p.pipe, state, { call_0: { approved } });
          expect(resumed.interrupted).toBe(false);
          expect(llm.chat).toHaveBeenCalledTimes(n - k); // earlier steps are not re-run
          expect(resumed.content).toBe(`r-${n - 1 - k}`);
          expect(resumed.agentsUsed).toEqual(p.agents.map((a) => a.name));
          expect(p.s.invoked).toEqual(approved ? [{ text: "w" }] : []);
          const answer = String(toolMessages(llm.seen[0] as Dict[]).at(-1)?.content);
          expect(answer).toMatch(approved ? /sent/ : /APPROVAL DENIED/);
          if (k + 1 < n) {
            const next = lastUser(llm.seen[1] as Dict[]);
            if (full) {
              expect(next).toContain("Original request: go");
              expect(next).toContain(`(ops-agent): r-0`);
            } else {
              expect(next).toBe("r-0");
            }
          }
        },
      ),
      { numRuns: 16 },
    );
  });

  it("runStream ends a paused workflow with RUN_END interruptions; resumeStream finishes it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 3 }), async (n) => {
        const p = await pipeOf(n, 0);
        const llm = firstLlm(p, 0);
        const streaming = (chat: typeof llm) =>
          makeRunner({ llmClient: { chat: chat.chat, chatStream: scriptedStream([]) } as never });
        const events = await collect(streaming(llm).runStream(p.pipe, "go"));
        const end = (events.at(-1) as AgentEvent).data;
        expect(end.interruptions).toEqual([
          { id: "call_0", tool_name: p.s.toolName, arguments: { text: "w" } },
        ]);
        const state = clone(end.run_state) as Dict;
        expect(meta(state).step).toBe(0);
        const done = scripted((j) => llmResponse(`r-${j}`));
        const second = await collect(
          streaming(done).resumeStream(p.pipe, state, { call_0: { approved: true } }),
        );
        const last = (second.at(-1) as AgentEvent).data;
        expect(last.content).toBe(`r-${n - 1}`);
        expect(last.interruptions).toBeUndefined();
        expect(p.s.invoked).toEqual([{ text: "w" }]);
      }),
      { numRuns: 3 },
    );
  });

  it("a workflow that fails its id checks streams RUN_ERROR and no pause", async () => {
    const p = await pipeOf(1, 0);
    const runner = makeRunner({ llmClient: { chat: firstLlm(p, 0).chat } as never });
    const events = await collect(runner.runStream(p.pipe, "go", { userId: "bad id ! ?" }));
    expect(events.map((e) => e.type)).toContain(EventType.RUN_ERROR);
    expect((events.at(-1) as AgentEvent).data.interruptions).toBeUndefined();
  });

  it("a signed workflow state resumes; a changed step fails the signature", async () => {
    const key = "k".repeat(32);
    const config = () => new RunnerConfig({ persistState: false, runStateSecret: key });
    const p = await pipeOf(2, 1);
    const first = await runnerOf(firstLlm(p, 1), { config: config() }).run(p.pipe, "go");
    const state = clone(first.runState) as Dict;
    const forged = clone(state);
    meta(forged).input = "other";
    await expect(
      runnerOf(firstLlm(p, 9), { config: config() }).resume(p.pipe, forged, {}),
    ).rejects.toThrow(/signature does not match/);
    const done = await runnerOf(
      scripted(() => llmResponse("ok")),
      { config: config() },
    ).resume(p.pipe, state, { call_0: { approved: true } });
    expect(done.content).toBe("ok");
  });
});

/** Mutations of a paused workflow state's `metadata.workflow` block. */
const tampers: [string, (state: Dict) => void][] = [
  ["missing", (s) => delete (s.metadata as Dict).workflow],
  ["another workflow", (s) => (meta(s).agent = "other")],
  ["step past the end", (s) => (meta(s).step = 5)],
  ["step negative", (s) => (meta(s).step = -1)],
  ["input not a string", (s) => (meta(s).input = 1)],
  ["responses not a list", (s) => (meta(s).responses = "x")],
  [
    "more responses than steps",
    (s) => (meta(s).responses as Dict[]).push({ agent: "a", content: "b" }),
  ],
  ["a response not an object", (s) => ((meta(s).responses as unknown[])[0] = "x")],
  ["metadata not an object", (s) => (s.metadata = 3)],
];

describe("resume refuses a tampered or foreign workflow state", () => {
  it("each tampered workflow block throws before any tool runs", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 2 }), async (k) => {
        for (const [, mutate] of tampers) {
          const p = await pipeOf(3, k);
          const state = clone((await runnerOf(firstLlm(p, k)).run(p.pipe, "go")).runState) as Dict;
          mutate(state);
          await expect(
            runnerOf(firstLlm(p, 9)).resume(p.pipe, state, { call_0: { approved: true } }),
          ).rejects.toThrow(/metadata.workflow is missing or does not match workflow 'pipe'/);
          expect(p.s.invoked).toEqual([]);
        }
      }),
      { numRuns: 3 },
    );
  });

  it("a step pointing at another agent, or a non-Sequential workflow, is refused", async () => {
    const p = await pipeOf(2, 1);
    const state = clone((await runnerOf(firstLlm(p, 1)).run(p.pipe, "go")).runState) as Dict;
    const moved = clone(state);
    meta(moved).step = 0;
    meta(moved).responses = [];
    await expect(runnerOf(firstLlm(p, 9)).resume(p.pipe, moved, {})).rejects.toThrow(
      /paused in agent 'ops-agent', not 's0'/,
    );
    const parallel = createParallelAgent("par", p.agents);
    await expect(runnerOf(firstLlm(p, 9)).resume(parallel, state, {})).rejects.toThrow(
      /workflow agents do not pause/,
    );
    expect(p.s.invoked).toEqual([]);
  });
});

describe("where a step deferral keeps APPROVAL PENDING", () => {
  it("a nested Sequential, a Loop step and a run given a context do not pause", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("nested", "loop", "context"), async (kind) => {
        const s = await ops();
        const llm = scripted((n) =>
          n === 0 ? toolCalls([callOf("call_0", s.toolName, { text: "w" })]) : llmResponse("done"),
        );
        const runner = runnerOf(llm);
        const resp =
          kind === "nested"
            ? await runner.run(
                createSequentialAgent("outer", [createSequentialAgent("inner", [s.agent])]),
                "go",
              )
            : kind === "loop"
              ? await runner.run(createLoopAgent("loop", s.agent, loopOnce), "go")
              : await runner.run(s.agent, "go", { context: createRunContext({ maxTurns: 5 }) });
        expect(resp.interrupted).toBe(false);
        expect(String(toolMessages(llm.seen[1] as Dict[]).at(-1)?.content)).toMatch(PENDING);
        expect(s.invoked).toEqual([]);
      }),
      { numRuns: 6 },
    );
  });
});

describe("module helpers", () => {
  it("withoutInterrupts turns pauses off for fn only; inheritInterrupts follows the parent", async () => {
    const s = await ops();
    const allowed = createRunContext({});
    allowInterrupts(allowed);
    const plain = createRunContext({});
    const own = s.agent.config.approvalHandler;
    const handlerIn = (ctx: ReturnType<typeof createRunContext>) =>
      approvalForCall(s.agent, ctx, "id")?.handler;
    await withoutInterrupts(allowed, async () => expect(handlerIn(allowed)).toBe(own));
    expect(handlerIn(allowed)).not.toBe(own);
    await withoutInterrupts(plain, async () => expect(handlerIn(plain)).toBe(own));
    expect(handlerIn(plain)).toBe(own);
    const child = createRunContext({});
    inheritInterrupts(plain, child);
    expect(handlerIn(child)).toBe(own);
    inheritInterrupts(allowed, child);
    expect(handlerIn(child)).not.toBe(own);
  });

  it("shareTaintUp taints every parent with what a pausing target read", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 3 }), (labels) => {
        const root = createRunContext({});
        allowInterrupts(root);
        const mid = createRunContext({});
        inheritInterrupts(root, mid);
        const leaf = createRunContext({});
        inheritInterrupts(mid, leaf);
        leaf.taint(...labels);
        shareTaintUp(leaf);
        expect([...root.dataLabels].sort()).toEqual([...labels].sort());
        expect([...mid.dataLabels].sort()).toEqual([...labels].sort());
      }),
      { numRuns: 10 },
    );
  });

  it("a stashed step plan is taken once, only by its own agent's run", async () => {
    const p = await pause(["x"]);
    const plan = planResume(p.agent, p.state, {});
    const ctx = createRunContext({});
    setStepResume(ctx, plan);
    expect(takeStepResume(null, p.agent)).toBeNull();
    expect(takeStepResume(ctx, new BaseAgent({ name: "other", instructions: "x" }))).toBeNull();
    expect(takeStepResume(ctx, p.agent)).toBe(plan);
    expect(takeStepResume(ctx, p.agent)).toBeNull();
  });
});
