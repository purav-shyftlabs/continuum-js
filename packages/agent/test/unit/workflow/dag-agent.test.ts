// Ported from tests/unit/agent/test_dag_agent.py @ continuum 2.1.0 (fa2f7de)
// DAGAgent: build API, cycle detection, dependency gating, concurrency, predecessor-output merging,
// FAIL_FAST / CONTINUE_ON_ERROR and memory_agent propagation. Stage graphs and outputs are generated;
// ordering-sensitive cases use manual deferreds instead of sleeps.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentResponse,
  type BaseAgent,
  FailStrategy,
  MergeStrategy,
  ResponseStatus,
  type RunContext,
} from "../../../src/index.js";
import {
  createDagAgent,
  DAGAgent,
  DAGCycleError,
  DAGStageError,
  type WorkflowRunner,
} from "../../../src/workflow/index.js";
import { agent, agentName, context, FakeWorkflowRunner, runs, text } from "./fake-runner.js";

/** Stage ids; never the fixed sink names the tests add ("merge", "c", "z"). */
const ids = (min = 1, max = 6) =>
  fc.uniqueArray(
    agentName.filter((n) => !["merge", "c", "z"].includes(n)),
    { minLength: min, maxLength: max },
  );

/** A runner whose run() is `fn`; saveTurn calls are kept. */
function runnerOf(fn: (a: BaseAgent, input: string) => Promise<AgentResponse>) {
  const turns: { agent: unknown }[] = [];
  const runner = {
    run: (a: BaseAgent, input: string, _o?: { context?: RunContext | null }) => fn(a, input),
    saveTurn: async (_s: string, _u: string, _a: string, o: { agent?: BaseAgent | null } = {}) => {
      turns.push({ agent: o.agent });
    },
    ensureRecorder: () => false,
    persistDecisionTrace: async () => {},
  } satisfies WorkflowRunner;
  return { runner, turns };
}

const response = (content: string) => new AgentResponse({ content, agentName: "x" });

function chain(names: string[]): DAGAgent {
  return createDagAgent(
    "chain",
    names.map((n, i) => [n, agent(n), i === 0 ? [] : [names[i - 1] as string]]),
  );
}

describe("TestDAGConstruction", () => {
  it("test_add_stage_chainable", () => {
    fc.assert(
      fc.property(ids(), (stageIds) => {
        const dag = new DAGAgent({ name: "dag" });
        for (const id of stageIds) expect(dag.addStage(id, agent(id))).toBe(dag);
      }),
      runs,
    );
  });

  it("test_duplicate_stage_id_raises", () => {
    fc.assert(
      fc.property(agentName, (id) => {
        const dag = new DAGAgent({ name: "dag" });
        dag.addStage(id, agent(id));
        expect(() => dag.addStage(id, agent(`${id}2`))).toThrow(
          expect.objectContaining({
            name: "ValueError",
            message: `DAGAgent 'dag': stage '${id}' already registered`,
          }),
        );
      }),
      runs,
    );
  });

  it("test_unknown_dependency_raises", () => {
    fc.assert(
      fc.property(agentName, agentName, (id, dep) => {
        const dag = new DAGAgent({ name: "dag" });
        expect(() => dag.addStage(id, agent(id), [dep])).toThrow(
          expect.objectContaining({
            name: "ValueError",
            message: `DAGAgent 'dag': stage '${id}' depends on '${dep}' which has not been registered yet`,
          }),
        );
      }),
      runs,
    );
  });

  it("test_cycle_detection_simple", () => {
    fc.assert(
      fc.property(ids(2, 6), (names) => {
        const dag = chain(names);
        // Inject a back-edge from the first stage to the last (bypassing addStage's check).
        const first = names[0] as string;
        (dag._stages.get(first) as { dependsOn: string[] }).dependsOn = [names.at(-1) as string];
        const cycle = [first, ...names.slice(1).reverse(), first];
        expect(() => dag.validateNoCycles()).toThrow(DAGCycleError);
        try {
          dag.validateNoCycles();
        } catch (e) {
          expect((e as DAGCycleError).cyclePath).toEqual(cycle);
          expect((e as Error).message).toBe(`Cycle detected in DAG: ${cycle.join(" → ")}`);
          expect((e as Error).name).toBe("DAGCycleError");
        }
      }),
      runs,
    );
  });

  it("test_no_stages_raises_on_execute", async () => {
    const dag = new DAGAgent({ name: "dag" });
    const { runner } = runnerOf(async () => response("x"));
    await expect(dag.execute("input", runner, context())).rejects.toMatchObject({
      name: "AgentConfigurationError",
      message: "DAGAgent 'dag' has no stages",
    });
  });

  it("test_create_dag_agent_factory", () => {
    fc.assert(
      fc.property(ids(), (names) => {
        const dag = chain(names);
        expect(dag).toBeInstanceOf(DAGAgent);
        expect(dag._stages.size).toBe(names.length);
      }),
      runs,
    );
  });
});

describe("TestDAGSequential", () => {
  it("test_single_stage", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, text, async (id, out) => {
        const dag = new DAGAgent({ name: "dag" }).addStage(id, agent(id));
        const resp = await dag.execute(
          "input",
          new FakeWorkflowRunner({ reply: () => out }),
          context(),
        );
        expect(resp.status).toBe(ResponseStatus.SUCCESS);
        expect(resp.content).toBe(out);
      }),
      runs,
    );
  });

  it("test_chain_passes_output", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (original) => {
        const dag = createDagAgent("dag", [
          ["a", agent("a"), []],
          ["b", agent("b"), ["a"]],
        ]);
        const runner = new FakeWorkflowRunner({ reply: (a) => `${a.name}_out` });
        const resp = await dag.execute(original, runner, context());
        expect(runner.runs.map((r) => [r.agent, r.input])).toEqual([
          ["a", original],
          ["b", "a_out"], // a single predecessor's output is passed through as-is
        ]);
        expect(resp.content).toBe("b_out");
      }),
      runs,
    );
  });

  it("test_terminal_is_last_stage", async () => {
    await fc.assert(
      fc.asyncProperty(ids(1, 6), async (names) => {
        const runner = new FakeWorkflowRunner({ reply: (a) => a.name.toUpperCase() });
        const resp = await chain(names).execute("in", runner, context());
        expect(resp.content).toBe((names.at(-1) as string).toUpperCase());
        expect(resp.agentsUsed).toEqual(names);
      }),
      runs,
    );
  });
});

describe("TestDAGParallel", () => {
  it("test_independent_stages_run_concurrently", async () => {
    const started: string[] = [];
    const release: Array<() => void> = [];
    const { runner } = runnerOf(
      (a) =>
        new Promise((resolve) => {
          started.push(a.name);
          release.push(() => resolve(response(`${a.name}_out`)));
        }),
    );
    const dag = new DAGAgent({ name: "dag" }).addStage("a", agent("a")).addStage("b", agent("b"));
    const done = dag.execute("input", runner, context());
    await new Promise((r) => setTimeout(r, 0));
    // Both started before either finished.
    expect(started).toEqual(["a", "b"]);
    for (const r of release) r();
    expect((await done).content).toBe("## a\na_out\n\n## b\nb_out");
  });

  it("test_fan_in_waits_for_all_predecessors", async () => {
    await fc.assert(
      fc.asyncProperty(ids(2, 5), async (preds) => {
        const completed: string[] = [];
        const pending = new Map<string, () => void>();
        const { runner } = runnerOf(
          (a) =>
            new Promise((resolve) => {
              const finish = () => {
                completed.push(a.name);
                resolve(response(`${a.name}_out`));
              };
              if (a.name === "merge") finish();
              else pending.set(a.name, finish);
            }),
        );
        const dag = createDagAgent("fan_in", [
          ...preds.map((p): [string, BaseAgent, string[]] => [p, agent(p), []]),
          ["merge", agent("merge"), preds],
        ]);
        const done = dag.execute("input", runner, context());
        // Release predecessors one by one in reverse; merge must not run before the last one.
        for (const p of [...preds].reverse()) {
          await new Promise((r) => setTimeout(r, 0));
          expect(completed).not.toContain("merge");
          pending.get(p)?.();
        }
        await done;
        expect(completed.at(-1)).toBe("merge");
        expect(completed.slice(0, -1).sort()).toEqual([...preds].sort());
      }),
      { numRuns: 10 },
    );
  });

  it("test_merge_strategy_concatenate", async () => {
    await fc.assert(
      fc.asyncProperty(ids(2, 5), text, async (preds, original) => {
        const dag = createDagAgent(
          "merge",
          [
            ...preds.map((p): [string, BaseAgent, string[]] => [p, agent(p), []]),
            ["c", agent("c"), preds],
          ],
          { mergeStrategy: MergeStrategy.CONCATENATE },
        );
        const runner = new FakeWorkflowRunner({ reply: (a) => `${a.name}_out` });
        await dag.execute(original, runner, context());
        const cInput = runner.runs.find((r) => r.agent === "c")?.input;
        expect(cInput).toBe(preds.map((p) => `## ${p}\n${p}_out`).join("\n\n"));
      }),
      runs,
    );
  });

  it("test_merge_strategy_structured", async () => {
    await fc.assert(
      fc.asyncProperty(ids(2, 5), text, async (preds, out) => {
        const dag = createDagAgent(
          "merge",
          [
            ...preds.map((p): [string, BaseAgent, string[]] => [p, agent(p), []]),
            ["z", agent("z"), preds],
          ],
          { mergeStrategy: MergeStrategy.STRUCTURED },
        );
        const runner = new FakeWorkflowRunner({ reply: (a) => `${a.name}:${out}` });
        await dag.execute("original", runner, context());
        const zInput = runner.runs.find((r) => r.agent === "z")?.input as string;
        const data = JSON.parse(zInput);
        for (const p of preds) expect(data[p]).toBe(`${p}:${out}`);
        // Dependency order, indent 2, ASCII-escaped: Python json.dumps(outputs, indent=2).
        expect(zInput).toBe(
          pyJsonDumps(new Map(preds.map((p) => [p, `${p}:${out}`])), { indent: 2 }),
        );
      }),
      runs,
    );
  });
});

describe("TestDAGFailStrategy", () => {
  it("test_fail_fast_raises_on_stage_error", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (msg) => {
        const dag = new DAGAgent({ name: "dag", failStrategy: FailStrategy.FAIL_FAST })
          .addStage("bad", agent("bad"))
          .addStage("good", agent("good"));
        const runner = new FakeWorkflowRunner({
          reply: (a) => (a.name === "bad" ? new Error(msg) : "ok"),
        });
        const err = await dag.execute("input", runner, context()).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(DAGStageError);
        expect((err as DAGStageError).stageId).toBe("bad");
        expect((err as DAGStageError).message).toBe(`Stage 'bad' failed: ${msg}`);
        expect((err as DAGStageError).context.failed_agent).toBe("bad");
      }),
      runs,
    );
  });

  it("test_continue_on_error_returns_partial", async () => {
    const dag = new DAGAgent({ name: "dag", failStrategy: FailStrategy.CONTINUE_ON_ERROR })
      .addStage("bad", agent("bad"))
      .addStage("good", agent("good"));
    const runner = new FakeWorkflowRunner({
      reply: (a) => (a.name === "bad" ? new Error("stage failed") : `${a.name}_ok`),
    });
    const resp = await dag.execute("input", runner, context());
    expect(resp.status).toBe(ResponseStatus.SUCCESS);
    expect(resp.content).toBe("good_ok");
  });
});

describe("TestDAGMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", async () => {
    const dag = new DAGAgent({ name: "dag" }).addStage("a", agent("a"));
    const runner = new FakeWorkflowRunner({ reply: () => "result" });
    await dag.execute("input", runner, context("sess-1"));
    expect(runner.turns).toHaveLength(1);
    expect(runner.turns[0]?.agent).toBeNull();
  });

  it("test_save_turn_uses_memory_agent_when_set", async () => {
    const mem = agent("mem");
    const dag = new DAGAgent({ name: "dag", memoryAgent: mem }).addStage("a", agent("a"));
    const runner = new FakeWorkflowRunner({ reply: () => "result" });
    await dag.execute("input", runner, context("sess-1"));
    expect(runner.turns[0]?.agent).toBe(mem);
  });

  it("test_create_dag_agent_passes_memory_agent", () => {
    const mem = agent("mem");
    const dag = createDagAgent("pipeline", [["a", agent("a"), []]], { memoryAgent: mem });
    expect(dag.memoryAgent).toBe(mem);
  });
});
