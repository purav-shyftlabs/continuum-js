// TS-only: every top-level run owns its own Langfuse trace. Python leaves the trace context set
// after a run, so later runs in the same async context (and their scores) pile onto the first
// trace; the TS runner runs each run, stream, workflow and fork in its own trace context (an
// intentional difference, docs/observability.md). Also: fork records a trace like run() (Python's
// fork records none of its own), and no span carries a secret held by a live client.
import {
  forkTraceContext,
  getCurrentTraceId,
  observe,
  setTraceContext,
  TracingManager,
} from "@shyftlabs/continuum-observability";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { DecisionStep, DecisionTrace, getTraceStore, StepKind } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgentRunner, BaseAgent } from "../../../src/index.js";
import { llmResponse, makeAgent, makeRunner, workflowAgent } from "./runner-fakes.js";

type Dict = Record<string, unknown>;

interface Recorded {
  id: string;
  name: string;
  metadata: Dict;
  /** Every body this trace's client (or a span under it) received, for leak checks. */
  bodies: Dict[];
  spans: string[];
}

/** A trace client stand-in recording span names and every body it is given. */
function client(t: Recorded): Dict {
  const self: Dict = {
    span: (b: Dict) => {
      t.bodies.push(b);
      t.spans.push(String(b.name));
      return self;
    },
    generation: (b: Dict) => {
      t.bodies.push(b);
      t.spans.push(String(b.name));
      return self;
    },
    event: (b: Dict) => void t.bodies.push(b),
    score: (b: Dict) => void t.bodies.push(b),
    update: (b: Dict) => void t.bodies.push(b),
    end: (b: Dict = {}) => void t.bodies.push(b),
  };
  return self;
}

/** Record every trace the runner creates. `secret` sits on each live trace client. */
function recordTraces(secret = "unused"): Recorded[] {
  const traces: Recorded[] = [];
  vi.spyOn(TracingManager.prototype, "createTrace").mockImplementation((name, o = {}) => {
    const t: Recorded = {
      id: crypto.randomUUID(),
      name,
      metadata: (o.metadata ?? {}) as Dict,
      bodies: [o as Dict],
      spans: [],
    };
    traces.push(t);
    return { id: t.id, langfuseTrace: { ...client(t), apiKey: secret } } as never;
  });
  return traces;
}

const tracedLlm = (content: string, apiKey = "unused") => ({
  apiKey, // a live client holding a key: it must never reach a span
  chat: observe({ name: "llm_chat" })(async (..._a: unknown[]) => llmResponse(content)),
  chatStream: observe({ name: "llm_chat_stream", captureOutput: false })(async function* (
    ..._a: unknown[]
  ) {
    yield { content, model: "gpt-4o-mini" };
  }),
  isEnabled: true,
});

const drain = async (runner: AgentRunner, agent: BaseAgent, input: string): Promise<void> => {
  for await (const _ of runner.runStream(agent, input)) {
    // drain
  }
};

afterEach(() => {
  vi.restoreAllMocks();
  getTraceStore.cacheClear();
});

describe("each top-level run owns its trace", () => {
  it("run/run, runStream/run, workflow/run in one async context: one trace per run", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z]{1,8}$/), async (reply) => {
        vi.restoreAllMocks();
        const traces = recordTraces();
        const runner = makeRunner({ llmClient: tracedLlm(reply) as never });
        const ids: (string | null)[] = [];
        await forkTraceContext(async () => {
          ids.push((await runner.run(makeAgent(), "a")).traceId);
          expect(getCurrentTraceId()).toBeNull(); // nothing left behind for the next run
          ids.push((await runner.run(makeAgent(), "b")).traceId);
          await drain(runner, makeAgent(), "c");
          expect(getCurrentTraceId()).toBeNull();
          ids.push((await runner.run(makeAgent(), "d")).traceId);
          await runner.run(workflowAgent(), "e");
          expect(getCurrentTraceId()).toBeNull();
          ids.push((await runner.run(makeAgent(), "f")).traceId);
        });
        expect(traces).toHaveLength(6);
        expect(new Set(traces.map((t) => t.id)).size).toBe(6);
        // Responses report the trace they ran under, each its own.
        expect(ids).toEqual([traces[0]?.id, traces[1]?.id, traces[3]?.id, traces[5]?.id]);
        for (const t of [traces[0], traces[1], traces[3], traces[5]]) {
          expect(t?.spans).toContain("llm_chat");
          expect(t?.spans.at(-1)).toBe("trace_run_end");
        }
        expect(traces[2]?.spans).toContain("llm_chat_stream");
      }),
      { numRuns: 5 },
    );
  });

  it("a run inside a caller's trace still joins it (nested runs are not owners)", async () => {
    const traces = recordTraces();
    const runner = makeRunner({ llmClient: tracedLlm("x") as never });
    const outer: Recorded = { id: "outer", name: "outer", metadata: {}, bodies: [], spans: [] };
    await forkTraceContext(async () => {
      setTraceContext({ trace_id: outer.id, trace_client: client(outer) as never });
      const r1 = await runner.run(makeAgent(), "a");
      const r2 = await runner.run(makeAgent(), "b");
      expect([r1.traceId, r2.traceId]).toEqual([outer.id, outer.id]);
      expect(getCurrentTraceId()).toBe(outer.id); // the caller's trace is left in place
    });
    expect(traces).toHaveLength(0);
    expect(outer.spans.filter((s) => s === "llm_chat")).toHaveLength(2);
  });
});

describe("fork", () => {
  it("owns a trace with its turn and llm spans and records its lineage", async () => {
    overrideSettings({ decisionTraceStore: "memory", decisionTraceEnabled: true });
    getTraceStore.cacheClear();
    const store = getTraceStore();
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z0-9]{4,10}$/),
        fc.stringMatching(/^s[0-9]{1,3}$/),
        async (runId, stepId) => {
          vi.restoreAllMocks();
          const parent = new DecisionTrace({ runId, rootAgent: "a" });
          parent.steps.push(
            new DecisionStep({
              stepId,
              kind: StepKind.LLM_CALL,
              agentName: "a",
              messagesSnapshot: [{ role: "user", content: "hi" }],
            }),
          );
          await store.save(parent);
          const traces = recordTraces();
          const runner = makeRunner({ llmClient: tracedLlm("ok") as never });
          const agent = new BaseAgent({ name: "a", instructions: "t" });
          await forkTraceContext(async () => {
            await runner.run(makeAgent(), "before");
            const resp = await runner.fork(runId, stepId, { agent });
            expect(getCurrentTraceId()).toBeNull();
            expect(resp.content).toBe("ok");
          });
          expect(traces).toHaveLength(2); // the fork did not land in the earlier run's trace
          const fork = traces[1] as Recorded;
          expect(fork.name).toBe("agent-run-a");
          expect(fork.metadata).toMatchObject({ parent_run_id: runId, forked_from_step: stepId });
          expect(fork.spans).toEqual(["turn.1", "llm_chat", "report_metrics", "trace_run_end"]);
        },
      ),
      { numRuns: 5 },
    );
  });
});

describe("secrets", () => {
  it("an apiKey held by live clients never appears in a span input or output", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^sk-[A-Za-z0-9]{20,32}$/), async (secret) => {
        vi.restoreAllMocks();
        const traces = recordTraces(secret);
        const runner = makeRunner({ llmClient: tracedLlm("fine", secret) as never });
        await forkTraceContext(async () => {
          await runner.run(makeAgent(), "hello");
          await drain(runner, makeAgent(), "hello again");
        });
        expect(traces).toHaveLength(2);
        for (const t of traces) {
          expect(t.spans.length).toBeGreaterThan(2);
          expect(JSON.stringify(t.bodies)).not.toContain(secret);
        }
      }),
      { numRuns: 10 },
    );
  });
});
