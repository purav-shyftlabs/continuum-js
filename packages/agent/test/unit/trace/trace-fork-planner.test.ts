// Ported from tests/unit/agent/trace/test_trace_fork_planner.py @ continuum 2.1.0 (fa2f7de)
// PlannerAgent is Forkable: stage 0 is the plan, stage k the k-th executed step. A mid-plan fork
// re-uses the plan embedded in the parent's stage-0 marker; forking the plan re-plans via execute().
// Plan lengths, fork points and overrides are generated.
import { type DecisionTrace, StepKind, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentResponse,
  BaseAgent,
  createRunContext,
  isForkable,
  ResponseStatus,
  type RunContext,
} from "../../../src/index.js";
import { PlannerAgent, type WorkflowRunner } from "../../../src/workflow/index.js";
import { runs, text } from "../workflow/fake-runner.js";

const makePlanner = () =>
  new PlannerAgent({
    name: "research-planner",
    agent: new BaseAgent({ name: "worker", instructions: "Do the step." }),
  });

const plan = (n: number) =>
  Array.from({ length: n }, (_, k) => ({ step_id: String(k + 1), instruction: `step ${k + 1}` }));

/** Stage-0 plan marker + one LLM call per executed step; returns the trace, step ids and plan. */
function parentTraceWithPlan(n: number): [DecisionTrace, string[], Record<string, string>[]] {
  const p = plan(n);
  const rec = new TraceRecorder("planner-parent", "research-planner", "", { checkpoint: true });
  rec.record(StepKind.WORKFLOW_STEP, "research-planner", {
    agentStack: ["research-planner"],
    decision: { stage: 0, label: "plan", plan: p },
  });
  const ids: string[] = [];
  for (let k = 0; k < n; k++) {
    rec.recordWorkflowStep("research-planner", {
      stage: k + 1,
      label: "worker",
      agentStack: ["research-planner"],
    });
    ids.push(
      rec.recordLlmCall("worker", 1, {
        output: `out ${k + 1}`,
        agentStack: ["research-planner", "worker"],
        messagesSnapshot: [{ role: "user", content: `input ${k + 1}` }],
      }),
    );
  }
  return [rec.buildTrace({ finalResponse: `out ${n}` }), ids, p];
}

class FakeRunner {
  persisted: DecisionTrace | null = null;
  ensureRecorder(context: RunContext, rootAgent: string, query = ""): boolean {
    if (context.recorder != null) return false;
    context.recorder = new TraceRecorder(context.runId, rootAgent, query, { checkpoint: true });
    return true;
  }
  async persistDecisionTrace(context: RunContext): Promise<void> {
    this.persisted = (context.recorder as TraceRecorder).trace;
  }
}
const asRunner = (r: unknown) => r as WorkflowRunner;
const noopRunner = asRunner({ ensureRecorder: () => false });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("test_trace_fork_planner", () => {
  it("test_planner_satisfies_forkable", () => {
    expect(isForkable(makePlanner())).toBe(true);
  });

  it("test_planner_resume_from_mid_plan_step", async () => {
    const forkPoint = fc
      .integer({ min: 1, max: 6 })
      .chain((n) => fc.tuple(fc.constant(n), fc.nat(n - 1)));
    await fc.assert(
      fc.asyncProperty(forkPoint, text, async ([n, k], edited) => {
        vi.restoreAllMocks();
        const [parent, ids, p] = parentTraceWithPlan(n);
        const captured: Record<string, unknown> = {};
        vi.spyOn(PlannerAgent.prototype, "drive").mockImplementation(async function (
          this: PlannerAgent,
          steps,
          input,
          _runner,
          context,
          o,
        ) {
          Object.assign(captured, { steps, input, startStage: o.startStage, goal: o.goal });
          const r = new AgentResponse({
            content: "ok",
            agentName: this.name,
            status: ResponseStatus.SUCCESS,
          });
          r.runId = context.runId;
          return r;
        });
        const runner = new FakeRunner();
        const ctx = createRunContext({ maxTurns: 5 });
        const resp = await makePlanner().resumeFrom({
          parentTrace: parent,
          fromStep: ids[k] as string,
          override: { replace_last_user: edited },
          runner: asRunner(runner),
          context: ctx,
        });
        expect(captured.startStage).toBe(k + 1);
        expect(captured.steps).toEqual(p);
        expect(captured.input).toBe(edited);
        expect(captured.goal).toBe(parent.userQuery);
        expect(resp.runId).toBe(ctx.runId);
        const trace = (ctx.recorder as TraceRecorder).trace;
        expect(trace.parentRunId).toBe("planner-parent");
        expect(trace.forkedFromStep).toBe(ids[k]);
        expect((trace.edit as Record<string, unknown>).stage).toBe(k + 1);
        expect(PlannerAgent.recoverPlan(trace)).toEqual(p);
        expect(runner.persisted).not.toBeNull();
      }),
      runs,
    );
  });

  it("test_planner_resume_from_plan_replans", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (n) => {
        vi.restoreAllMocks();
        const [parent] = parentTraceWithPlan(n);
        const captured: Record<string, unknown> = {};
        vi.spyOn(PlannerAgent.prototype, "execute").mockImplementation(async function (
          this: PlannerAgent,
          input,
          _runner,
          context,
        ) {
          captured.input = input;
          const r = new AgentResponse({
            content: "replanned",
            agentName: this.name,
            status: ResponseStatus.SUCCESS,
          });
          r.runId = context.runId;
          return r;
        });
        const runner = new FakeRunner();
        const ctx = createRunContext({ maxTurns: 5 });
        // The stage-0 marker has no messagesSnapshot: the goal falls back to the user query.
        const resp = await makePlanner().resumeFrom({
          parentTrace: parent,
          fromStep: parent.steps[0]?.stepId as string,
          override: null,
          runner: asRunner(runner),
          context: ctx,
        });
        expect(captured.input).toBe(parent.userQuery);
        expect(resp.runId).toBe(ctx.runId);
        const trace = (ctx.recorder as TraceRecorder).trace;
        expect(trace.parentRunId).toBe("planner-parent");
        expect((trace.edit as Record<string, unknown>).stage).toBe(0);
        expect(runner.persisted).not.toBeNull();
      }),
      runs,
    );
  });

  it("test_planner_resume_from_unknown_step_raises", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z-]{1,20}$/), async (missing) => {
        const [parent] = parentTraceWithPlan(2);
        await expect(
          makePlanner().resumeFrom({
            parentTrace: parent,
            fromStep: `x-${missing}`,
            override: null,
            runner: noopRunner,
            context: createRunContext({ maxTurns: 5 }),
          }),
        ).rejects.toMatchObject({
          name: "ValueError",
          message: expect.stringMatching(/not found/),
        });
      }),
      runs,
    );
  });

  it("test_planner_resume_mid_plan_without_embedded_plan_raises", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (out) => {
        const rec = new TraceRecorder("legacy-parent", "research-planner", "", {
          checkpoint: true,
        });
        rec.recordWorkflowStep("research-planner", { stage: 0, label: "plan" });
        rec.recordWorkflowStep("research-planner", { stage: 1, label: "worker" });
        const sid = rec.recordLlmCall("worker", 1, {
          output: out,
          messagesSnapshot: [{ role: "user", content: "input 1" }],
        });
        const parent = rec.buildTrace({ finalResponse: out });
        await expect(
          makePlanner().resumeFrom({
            parentTrace: parent,
            fromStep: sid,
            override: null,
            runner: noopRunner,
            context: createRunContext({ maxTurns: 5 }),
          }),
        ).rejects.toMatchObject({
          name: "ValueError",
          message: expect.stringMatching(/no recoverable plan/),
        });
      }),
      runs,
    );
  });
});
