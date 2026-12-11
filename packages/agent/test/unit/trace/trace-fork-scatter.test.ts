// Ported from tests/unit/agent/trace/test_trace_fork_scatter.py @ continuum 2.1.0 (fa2f7de)
// ScatterAgent ordered capture + Forkable: one marker per branch plus the gather stage, contiguous
// stage-indexed segments; resumeFrom re-runs ONLY the forked branch, recovers siblings from the
// parent trace, applies the override and stamps lineage. Branch names and slices are generated.
import { type DecisionTrace, StepKind, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentResponse,
  type BaseAgent,
  createRunContext,
  isForkable,
  MergeStrategy,
  ResponseStatus,
  type RunContext,
} from "../../../src/index.js";
import {
  ScatterAgent,
  ScatterConfig,
  segmentByMarkers,
  type WorkflowRunner,
} from "../../../src/workflow/index.js";
import { agent, agentName, runs, text } from "../workflow/fake-runner.js";

// Explicit slices: no LLM splitting; CONCATENATE: no LLM merge.
const makeScatter = (names: string[]) =>
  new ScatterAgent({
    name: "market-scatter",
    agents: names.map(agent),
    inputSlices: names.map((n) => `slice ${n}`),
    scatterConfig: new ScatterConfig({ mergeStrategy: MergeStrategy.CONCATENATE }),
  });

/** Records one LLM step per branch into whatever recorder the branch context carries. */
class FakeRunner implements WorkflowRunner {
  runs: string[] = [];
  persisted: DecisionTrace | null = null;
  ensureRecorder(context: RunContext, rootAgent: string, query = ""): boolean {
    context.recorder = new TraceRecorder(context.runId, rootAgent, query, { checkpoint: true });
    return true;
  }
  async run(a: BaseAgent, input: string, o: { context?: RunContext | null } = {}) {
    this.runs.push(a.name);
    (o.context?.recorder as TraceRecorder | null)?.recordLlmCall(a.name, 1, {
      output: `${a.name} out`,
      agentStack: [a.name],
      messagesSnapshot: [{ role: "user", content: input }],
    });
    return new AgentResponse({
      content: `${a.name} out`,
      agentName: a.name,
      status: ResponseStatus.SUCCESS,
    });
  }
  async saveTurn(): Promise<void> {}
  async persistDecisionTrace(context: RunContext): Promise<void> {
    this.persisted = (context.recorder as TraceRecorder).trace;
  }
}

/** A parent trace as execute() records it: n branch segments plus the gather stage n. */
function parentScatterTrace(names: string[]): [DecisionTrace, string[]] {
  const rec = new TraceRecorder("scatter-parent", "market-scatter", "", { checkpoint: true });
  const ids = names.map((n, i) => {
    rec.recordWorkflowStep("market-scatter", {
      stage: i,
      label: n,
      agentStack: ["market-scatter"],
    });
    return rec.recordLlmCall(n, 1, {
      output: `${n} cached`,
      agentStack: ["market-scatter", n],
      messagesSnapshot: [{ role: "user", content: `slice ${n}` }],
    });
  });
  rec.recordWorkflowStep("market-scatter", {
    stage: names.length,
    label: "gather",
    agentStack: ["market-scatter"],
  });
  rec.record(StepKind.LLM_CALL, "market-scatter", {
    agentStack: ["market-scatter"],
    output: "merged cached",
  });
  return [rec.buildTrace({ finalResponse: "merged cached" }), ids];
}

const branchNames = fc.uniqueArray(agentName, { minLength: 2, maxLength: 4 });

describe("test_trace_fork_scatter", () => {
  it("test_scatter_satisfies_forkable", () => {
    expect(isForkable(makeScatter(["financials", "competitors", "news"]))).toBe(true);
  });

  it("test_scatter_ordered_capture_one_marker_per_branch", async () => {
    await fc.assert(
      fc.asyncProperty(branchNames, text, async (names, query) => {
        const runner = new FakeRunner();
        const ctx = createRunContext({ maxTurns: 5 });
        const result = await makeScatter(names).execute(query, runner, ctx, null);

        expect(result.status).toBe(ResponseStatus.SUCCESS);
        expect([...runner.runs].sort()).toEqual([...names].sort());
        const trace = runner.persisted as DecisionTrace;
        const [stepStage, stageFirst] = segmentByMarkers(trace);
        const n = names.length;

        const markers = trace.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
        expect(markers.map((m) => m.decision)).toEqual([
          ...names.map((label, stage) => ({ stage, label })),
          { stage: n, label: "gather" },
        ]);
        const stages = trace.steps
          .filter((s) => s.kind !== StepKind.WORKFLOW_STEP)
          .map((s) => stepStage.get(s.stepId));
        expect(stages).toEqual([...names.keys(), n]);
        expect([...stageFirst.keys()]).toEqual([...names.keys(), n]);
        for (const s of trace.steps) {
          if (s.kind !== StepKind.WORKFLOW_STEP && (stepStage.get(s.stepId) as number) < n) {
            expect(s.agentStack[0]).toBe("market-scatter");
          }
        }
        // The gather step records the strategy and the merged output.
        const gather = trace.steps.at(-1);
        expect(gather?.decision).toEqual({ merge_strategy: "concatenate" });
        expect(gather?.output).toBe(result.content);
        const ids = trace.steps.map((s) => s.stepId);
        expect(new Set(ids).size).toBe(ids.length);
      }),
      runs,
    );
  });

  it("test_scatter_resume_reruns_only_forked_branch", async () => {
    await fc.assert(
      fc.asyncProperty(branchNames, fc.nat(), text, async (names, k, edited) => {
        const pick = k % names.length;
        const [parent, ids] = parentScatterTrace(names);
        const runner = new FakeRunner();
        const ctx = createRunContext({ maxTurns: 5 });
        const result = await makeScatter(names).resumeFrom({
          parentTrace: parent,
          fromStep: ids[pick] as string,
          override: { replace_last_user: edited },
          runner,
          context: ctx,
        });

        expect(runner.runs).toEqual([names[pick]]);
        expect(result.content).toBe(
          names.map((n, i) => `## ${n}\n${n} ${i === pick ? "out" : "cached"}`).join("\n\n"),
        );
        const trace = (ctx.recorder as TraceRecorder).trace;
        const forked = trace.steps.filter((s) => s.agentName === names[pick] && s.messagesSnapshot);
        expect(forked.at(-1)?.messagesSnapshot?.at(-1)?.content).toBe(edited);
        expect(trace.parentRunId).toBe("scatter-parent");
        expect(trace.forkedFromStep).toBe(ids[pick]);
        expect((trace.edit as { stage: number }).stage).toBe(pick);
        expect(result.runId).toBe(ctx.runId);
      }),
      runs,
    );
  });

  it("test_scatter_resume_unknown_step_raises", async () => {
    const [parent] = parentScatterTrace(["financials", "competitors", "news"]);
    const runner = { ensureRecorder: () => false } as unknown as WorkflowRunner;
    await expect(
      makeScatter(["financials", "competitors", "news"]).resumeFrom({
        parentTrace: parent,
        fromStep: "nope",
        override: null,
        runner,
        context: createRunContext({ maxTurns: 5 }),
      }),
    ).rejects.toThrow(/not found/);
  });
});
