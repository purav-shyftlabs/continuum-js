// TS-only: timeout/abort semantics of the concurrent orchestrators (spec 02 §4.1), with fake
// timers. A branch still pending at the timeout maps to TimeoutError("Task timed out") (Parallel)
// or "Timed out" (Scatter), its AbortSignal fires, and steps it records later never reach the
// parent trace. DAG FAIL_FAST abort stops stages still waiting on a dependency. Delays generated.
import { StepKind, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentResponse,
  type BaseAgent,
  FailStrategy,
  MergeStrategy,
  ParallelConfig,
  ResponseStatus,
  type RunContext,
} from "../../../src/index.js";
import {
  DAGAgent,
  ParallelAgent,
  ScatterAgent,
  ScatterConfig,
  type WorkflowRunner,
} from "../../../src/workflow/index.js";
import { agent, context } from "./fake-runner.js";

const TIMEOUT_S = 5;

/** Each branch records a start step, sleeps `delays[name]` ms (fake timers), then records a step. */
class SlowRunner implements WorkflowRunner {
  signals = new Map<string, AbortSignal | null>();
  constructor(private readonly delays: Map<string, number>) {}
  ensureRecorder(ctx: RunContext, root: string, query = ""): boolean {
    ctx.recorder = new TraceRecorder(ctx.runId, root, query);
    return true;
  }
  async persistDecisionTrace(): Promise<void> {}
  async saveTurn(): Promise<void> {}
  async run(a: BaseAgent, _input: string, o: { context?: RunContext | null } = {}) {
    const rec = o.context?.recorder as TraceRecorder;
    this.signals.set(a.name, o.context?.abortSignal ?? null);
    rec.recordLlmCall(a.name, 1, { output: "start", agentStack: [a.name] });
    await new Promise((r) => setTimeout(r, this.delays.get(a.name)));
    rec.recordLlmCall(a.name, 2, { output: "late-or-done", agentStack: [a.name] });
    return new AgentResponse({ content: `${a.name} done`, agentName: a.name });
  }
}

const delays = fc
  .array(fc.integer({ min: 0, max: 2 * TIMEOUT_S * 1000 }), { minLength: 1, maxLength: 5 })
  .filter((ds) => ds.every((d) => Math.abs(d - TIMEOUT_S * 1000) > 10));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function drive<T>(p: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(TIMEOUT_S * 1000 + 1);
  return p;
}

function checkTrace(ctx: RunContext, names: string[], slow: Set<string>): void {
  const steps = (ctx.recorder as TraceRecorder).trace.steps;
  for (const n of names) {
    const own = steps.filter((s) => s.agentName === n);
    // A timed-out branch keeps only what it recorded before the timeout.
    expect(own.map((s) => s.turn)).toEqual(slow.has(n) ? [1] : [1, 2]);
  }
  // Every branch is absorbed, timed out or not: one marker each.
  const markers = steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
  expect(markers.slice(0, names.length).map((m) => m.decision)).toEqual(
    names.map((label, stage) => ({ stage, label })),
  );
}

describe("ParallelAgent timeout (TS-only)", () => {
  it("maps unfinished branches to TimeoutError, aborts them and drops their late steps", async () => {
    await fc.assert(
      fc.asyncProperty(delays, async (ds) => {
        const names = ds.map((_, i) => `b${i}`);
        const slow = new Set(names.filter((_, i) => (ds[i] as number) > TIMEOUT_S * 1000));
        const runner = new SlowRunner(new Map(names.map((n, i) => [n, ds[i] as number])));
        const ctx = context();
        const par = new ParallelAgent({
          name: "par",
          agents: names.map(agent),
          parallelConfig: new ParallelConfig({
            mergeStrategy: MergeStrategy.CONCATENATE,
            timeout: TIMEOUT_S,
          }),
        });
        const result = await drive(par.execute("q", runner, ctx));

        const fast = names.filter((n) => !slow.has(n));
        if (fast.length === 0) {
          expect(result.status).toBe(ResponseStatus.ERROR);
          expect(result.content).toBe("All parallel agents failed");
          expect(result.error).toBe(names.map((n) => `${n}: Task timed out`).join("; "));
        } else {
          expect(result.agentsUsed).toEqual(fast);
        }
        for (const n of names) {
          const signal = runner.signals.get(n) as AbortSignal;
          expect(signal.aborted).toBe(slow.has(n));
          if (slow.has(n)) {
            expect((signal.reason as Error).name).toBe("TimeoutError");
            expect((signal.reason as Error).message).toBe("Task timed out");
          }
        }
        const steps = [...(ctx.recorder as TraceRecorder).trace.steps];
        // Let the abandoned branches finish: nothing they record reaches the parent trace.
        await vi.runAllTimersAsync();
        expect((ctx.recorder as TraceRecorder).trace.steps).toEqual(steps);
        checkTrace(ctx, names, slow);
      }),
      { numRuns: 15 },
    );
  });

  it("REQUIRE_ALL raises when a branch timed out", async () => {
    const runner = new SlowRunner(
      new Map([
        ["a", 0],
        ["b", TIMEOUT_S * 2000],
      ]),
    );
    const par = new ParallelAgent({
      name: "par",
      agents: [agent("a"), agent("b")],
      parallelConfig: new ParallelConfig({
        failStrategy: FailStrategy.REQUIRE_ALL,
        timeout: TIMEOUT_S,
      }),
    });
    const err = drive(par.execute("q", runner, context()).catch((e: unknown) => e));
    expect(await err).toMatchObject({
      name: "ParallelWorkflowError",
      message: "Some agents failed: ['b']",
      failedAgents: ["b"],
    });
  });
});

describe("ScatterAgent timeout (TS-only)", () => {
  it('maps unfinished branches to "Timed out", aborts them and drops their late steps', async () => {
    await fc.assert(
      fc.asyncProperty(delays, async (ds) => {
        const names = ds.map((_, i) => `b${i}`);
        const slow = new Set(names.filter((_, i) => (ds[i] as number) > TIMEOUT_S * 1000));
        const runner = new SlowRunner(new Map(names.map((n, i) => [n, ds[i] as number])));
        const ctx = context();
        const sc = new ScatterAgent({
          name: "sc",
          agents: names.map(agent),
          inputSlices: names,
          scatterConfig: new ScatterConfig({
            mergeStrategy: MergeStrategy.CONCATENATE,
            timeout: TIMEOUT_S,
          }),
        });
        const result = await drive(sc.execute("q", runner, ctx, null));

        if (slow.size === names.length) {
          expect(result.content).toBe("All scatter branches failed");
          expect(result.error).toBe(names.map((n) => `${n}: Timed out`).join("; "));
        } else {
          expect(result.agentsUsed).toEqual(names.filter((n) => !slow.has(n)));
        }
        for (const n of names) expect(runner.signals.get(n)?.aborted).toBe(slow.has(n));
        const steps = [...(ctx.recorder as TraceRecorder).trace.steps];
        await vi.runAllTimersAsync();
        expect((ctx.recorder as TraceRecorder).trace.steps).toEqual(steps);
        checkTrace(ctx, names, slow);
      }),
      { numRuns: 15 },
    );
  });
});

describe("DAGAgent FAIL_FAST abort (TS-only)", () => {
  it("stages still waiting on a dependency return without running", async () => {
    const ran: string[] = [];
    let releaseSlow!: () => void;
    const runner = {
      run: async (a: BaseAgent) => {
        ran.push(a.name);
        if (a.name === "bad") throw new Error("boom");
        if (a.name === "slow") await new Promise<void>((r) => (releaseSlow = r));
        return new AgentResponse({ content: a.name, agentName: a.name });
      },
      saveTurn: async () => {},
      ensureRecorder: () => false,
      persistDecisionTrace: async () => {},
    } satisfies WorkflowRunner;
    const dag = new DAGAgent({ name: "dag" })
      .addStage("slow", agent("slow"))
      .addStage("bad", agent("bad"))
      .addStage("after", agent("after"), ["slow"]);
    const done = dag.execute("in", runner, context()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    releaseSlow();
    expect(await done).toMatchObject({ name: "DAGStageError", stageId: "bad" });
    expect(ran).toEqual(["slow", "bad"]);
  });
});
