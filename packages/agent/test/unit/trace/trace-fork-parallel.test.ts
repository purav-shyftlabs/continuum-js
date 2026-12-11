// Ported from tests/unit/agent/trace/test_trace_fork_parallel.py @ continuum 2.1.0 (fa2f7de)
// ParallelAgent ordered capture + Forkable: concurrent branches land as deterministic, contiguous,
// stage-indexed segments; a fork re-runs ONLY the forked branch, recovers the siblings' cached
// outputs, applies the override and stamps lineage. Branch names and outputs are generated.
import { type DecisionTrace, StepKind, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentResponse,
  type BaseAgent,
  createRunContext,
  isForkable,
  MergeStrategy,
  ParallelConfig,
  ResponseStatus,
  type RunContext,
} from "../../../src/index.js";
import {
  ParallelAgent,
  segmentByMarkers,
  type WorkflowRunner,
} from "../../../src/workflow/index.js";
import { agent, agentName, runs, text } from "../workflow/fake-runner.js";

const makeParallel = (names: string[], strategy: MergeStrategy = MergeStrategy.CONCATENATE) =>
  new ParallelAgent({
    name: "parallel-search",
    agents: names.map(agent),
    parallelConfig: new ParallelConfig({ mergeStrategy: strategy }),
  });

/** Records an LLM step and a child tool step into the branch's recorder; canned content by name. */
class FakeRunner implements WorkflowRunner {
  persisted: DecisionTrace | null = null;
  runs: string[] = [];
  constructor(private readonly outputs: Map<string, string>) {}
  ensureRecorder(context: RunContext, rootAgent: string, query = ""): boolean {
    if (context.recorder != null) return false;
    context.recorder = new TraceRecorder(context.runId, rootAgent, query, { checkpoint: true });
    return true;
  }
  async persistDecisionTrace(context: RunContext): Promise<void> {
    this.persisted = (context.recorder as TraceRecorder).trace;
  }
  async saveTurn(): Promise<void> {}
  async run(a: BaseAgent, input: string, o: { context?: RunContext | null } = {}) {
    this.runs.push(a.name);
    const content = this.outputs.get(a.name) as string;
    const rec = o.context?.recorder as TraceRecorder | null;
    if (rec != null) {
      const parent = rec.recordLlmCall(a.name, 1, {
        output: `${a.name} llm`,
        agentStack: [a.name],
      });
      rec.recordToolCall(a.name, 1, "t", { q: input }, content, {
        parentId: parent,
        agentStack: [a.name],
      });
    }
    return new AgentResponse({ content, agentName: a.name, status: ResponseStatus.SUCCESS });
  }
}

const branchNames = fc.uniqueArray(agentName, { minLength: 2, maxLength: 4 });

describe("test_trace_fork_parallel", () => {
  it("test_parallel_satisfies_forkable", () => {
    expect(isForkable(makeParallel(["web", "db"]))).toBe(true);
  });

  it("test_parallel_ordered_capture_is_deterministic", async () => {
    await fc.assert(
      fc.asyncProperty(branchNames, text, async (names, query) => {
        const runner = new FakeRunner(new Map(names.map((n) => [n, `${n} output`])));
        const ctx = createRunContext({ maxTurns: 5 });
        const result = await makeParallel(names).execute(query, runner, ctx);

        expect(result.status).toBe(ResponseStatus.SUCCESS);
        expect(result.runId).toBe(ctx.runId);
        const trace = runner.persisted as DecisionTrace;
        const steps = trace.steps;

        // One marker per branch (stage i, label = agent name) plus the merge stage, in order.
        const markers = steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
        expect(markers.map((m) => m.decision)).toEqual([
          ...names.map((n, i) => ({ stage: i, label: n })),
          { stage: names.length, label: "merge" },
        ]);
        // Step ids are unique after renumbering.
        const ids = steps.map((s) => s.stepId);
        expect(new Set(ids).size).toBe(ids.length);
        // Branch steps contiguous and stage-indexed (2 per branch), then the merge step.
        const [stepStage, stageFirst] = segmentByMarkers(trace);
        const branchStages = steps
          .filter((s) => s.kind !== StepKind.WORKFLOW_STEP)
          .map((s) => stepStage.get(s.stepId));
        expect(branchStages).toEqual([...names.flatMap((_, i) => [i, i]), names.length]);
        expect([...stageFirst.keys()].sort()).toEqual([...names.keys(), names.length]);
        // The child tool step's parent id is remapped within its branch.
        for (const s of steps.filter((x) => x.kind === StepKind.TOOL_CALL)) {
          expect(ids.indexOf(s.parentId as string)).toBe(ids.indexOf(s.stepId) - 1);
        }
        // Orchestrator prepended to every absorbed branch step's stack.
        for (const s of steps) {
          if (s.kind !== StepKind.WORKFLOW_STEP) expect(s.agentStack[0]).toBe("parallel-search");
        }
      }),
      runs,
    );
  });

  it("test_parallel_resume_reruns_only_forked_branch", async () => {
    await fc.assert(
      fc.asyncProperty(branchNames, fc.nat(), text, async (names, k, edited) => {
        const pick = k % names.length;
        // Hand-built parent trace: one segment per branch with a cached output.
        const rec = new TraceRecorder("par-parent", "parallel-search", "", { checkpoint: true });
        const stepIds = names.map((n, stage) => {
          rec.recordWorkflowStep("parallel-search", {
            stage,
            label: n,
            agentStack: ["parallel-search"],
          });
          return rec.recordLlmCall(n, 1, {
            output: `${n} cached`,
            agentStack: ["parallel-search", n],
            messagesSnapshot: [{ role: "user", content: `${n} input` }],
          });
        });
        const parent = rec.buildTrace({ finalResponse: "merged" });

        const runner = new FakeRunner(
          new Map(names.map((n, i) => [n, i === pick ? `RERUN ${n}` : `${n} SHOULD NOT RUN`])),
        );
        const ctx = createRunContext({ maxTurns: 5 });
        const result = await makeParallel(names).resumeFrom({
          parentTrace: parent,
          fromStep: stepIds[pick] as string,
          override: { replace_last_user: edited },
          runner,
          context: ctx,
        });

        // Only the forked branch re-ran; the others came from the parent trace's cache.
        expect(runner.runs).toEqual([names[pick]]);
        expect(result.content).toBe(
          names.map((n, i) => `## ${n}\n${i === pick ? `RERUN ${n}` : `${n} cached`}`).join("\n\n"),
        );
        expect(result.runId).toBe(ctx.runId);
        // Lineage stamped back to the parent on the forked branch.
        const trace = (ctx.recorder as TraceRecorder).trace;
        expect(trace.parentRunId).toBe("par-parent");
        expect(trace.forkedFromStep).toBe(stepIds[pick]);
        expect((trace.edit as { stage: number }).stage).toBe(pick);
        expect(runner.persisted).not.toBeNull();
        // The re-run branch's input was the override-applied recovered input.
        const tool = trace.steps.filter((s) => s.kind === StepKind.TOOL_CALL);
        expect(tool.map((s) => (s.input as { args: { q: string } }).args.q)).toEqual([edited]);
        // No merge marker on resume.
        expect(trace.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP)).toHaveLength(1);
      }),
      runs,
    );
  });
});
