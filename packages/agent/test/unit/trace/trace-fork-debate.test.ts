// Ported from tests/unit/agent/trace/test_trace_fork_debate.py @ continuum 2.1.0 (fa2f7de)
// DebateAgent ordered capture + Forkable: pro (stage 0), con (stage 1) and judge (stage 2) land as
// contiguous stage-indexed segments; a debater fork re-runs the round, a judge fork re-runs only the
// judge with cached arguments; lineage is stamped. Topics and overrides are generated.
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
  TokenUsage,
} from "../../../src/index.js";
import { DebateAgent, segmentByMarkers, type WorkflowRunner } from "../../../src/workflow/index.js";
import { runs, text } from "../workflow/fake-runner.js";

const makeDebate = () =>
  new DebateAgent({
    name: "arch-debate",
    proAgent: new BaseAgent({ name: "arch-debate-pro", instructions: "Argue FOR." }),
    conAgent: new BaseAgent({ name: "arch-debate-con", instructions: "Argue AGAINST." }),
    judgeAgent: new BaseAgent({ name: "arch-debate-judge", instructions: "Synthesise." }),
  });

/** Records one LLM step into the (branch) context's recorder; deterministic content. */
class FakeRunner implements WorkflowRunner {
  persisted: DecisionTrace | null = null;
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
    (o.context?.recorder as TraceRecorder | null)?.recordLlmCall(a.name, 1, {
      output: `${a.name} says: ${[...input].slice(0, 40).join("")}`,
      agentStack: [a.name],
      messagesSnapshot: [{ role: "user", content: input }],
    });
    return new AgentResponse({
      content: `${a.name} output`,
      agentName: a.name,
      status: ResponseStatus.SUCCESS,
      usage: new TokenUsage(),
    });
  }
}

/** Hand-built parent trace: pro = stage 0, con = stage 1, judge = stage 2. */
function parentDebateTrace(): [DecisionTrace, Map<number, string>] {
  const rec = new TraceRecorder("debate-parent", "arch-debate", "", { checkpoint: true });
  const byStage = new Map<number, string>();
  const specs: [number, string, string][] = [
    [0, "arch-debate-pro", "round-input pro"],
    [1, "arch-debate-con", "round-input con"],
    [2, "arch-debate-judge", "assembled judge prompt"],
  ];
  for (const [stage, agent, userMsg] of specs) {
    rec.recordWorkflowStep("arch-debate", { stage, label: agent, agentStack: ["arch-debate"] });
    const sid = rec.recordLlmCall(agent, 1, {
      output: `${agent} output`,
      agentStack: ["arch-debate", agent],
      messagesSnapshot: [{ role: "user", content: userMsg }],
    });
    byStage.set(stage, sid);
  }
  return [rec.buildTrace({ finalResponse: "arch-debate-judge output" }), byStage];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("test_trace_fork_debate", () => {
  it("test_debate_satisfies_forkable", () => {
    expect(isForkable(makeDebate())).toBe(true);
  });

  it("test_debate_ordered_capture_is_stage_indexed", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (topic) => {
        const runner = new FakeRunner();
        const ctx = createRunContext({ maxTurns: 5 });
        const result = await makeDebate().execute(topic, runner, ctx);
        expect(result.runId).toBe(ctx.runId);
        const trace = runner.persisted as DecisionTrace;

        const markers = trace.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
        const decision = (i: number) => markers[i]?.decision as Record<string, unknown>;
        expect(markers.map((m) => (m.decision as Record<string, unknown>).stage)).toEqual([
          0, 1, 2,
        ]);
        expect(String(decision(0).label).startsWith("arch-debate-pro")).toBe(true);
        expect(String(decision(1).label).startsWith("arch-debate-con")).toBe(true);
        expect(decision(2).label).toBe("arch-debate-judge");

        for (const s of trace.steps) {
          if (s.kind !== StepKind.WORKFLOW_STEP) expect(s.agentStack[0]).toBe("arch-debate");
        }
        const ids = trace.steps.map((s) => s.stepId);
        expect(new Set(ids).size).toBe(ids.length);

        const [stepStage, stageFirst] = segmentByMarkers(trace);
        const stages = new Set(
          trace.steps
            .filter((s) => s.kind !== StepKind.WORKFLOW_STEP)
            .map((s) => stepStage.get(s.stepId)),
        );
        expect(stages).toEqual(new Set([0, 1, 2]));
        expect(new Set(stageFirst.keys())).toEqual(new Set([0, 1, 2]));
      }),
      runs,
    );
  });

  it("test_debate_resume_from_debater_reruns_round", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(0, 1), text, async (stage, edited) => {
        vi.restoreAllMocks();
        const [parent, byStage] = parentDebateTrace();
        const captured: Record<string, unknown> = {};
        vi.spyOn(DebateAgent.prototype, "runDebaters").mockImplementation(async (input) => {
          captured.debatersInput = input;
          return ["pro out", "con out", new TokenUsage()];
        });
        vi.spyOn(DebateAgent.prototype, "runJudge").mockImplementation(async (input, pro, con) => {
          Object.assign(captured, { judgeTopic: input, judgePro: pro, judgeCon: con });
          return ["synthesis", new TokenUsage()];
        });
        const runner = new FakeRunner();
        const ctx = createRunContext({ maxTurns: 5 });
        const resp = await makeDebate().resumeFrom({
          parentTrace: parent,
          fromStep: byStage.get(stage) as string,
          override: { replace_last_user: edited },
          runner,
          context: ctx,
        });
        expect(captured.debatersInput).toBe(edited);
        expect(captured.judgeTopic).toBe(edited);
        expect([captured.judgePro, captured.judgeCon]).toEqual(["pro out", "con out"]);
        expect(resp.runId).toBe(ctx.runId);
        const trace = (ctx.recorder as TraceRecorder).trace;
        expect(trace.parentRunId).toBe("debate-parent");
        expect(trace.forkedFromStep).toBe(byStage.get(stage));
        expect((trace.edit as Record<string, unknown>).stage).toBe(stage);
        expect(runner.persisted).not.toBeNull();
      }),
      runs,
    );
  });

  it("test_debate_resume_from_judge_reuses_arguments", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (edited) => {
        vi.restoreAllMocks();
        const [parent, byStage] = parentDebateTrace();
        const captured: Record<string, unknown> = {};
        vi.spyOn(DebateAgent.prototype, "runDebaters").mockImplementation(async () => {
          captured.debatersRan = true;
          return ["should not run", "should not run", new TokenUsage()];
        });
        vi.spyOn(DebateAgent.prototype, "invokeJudge").mockImplementation(
          async (input, pro, con) => {
            Object.assign(captured, { judgeInput: input, pro, con });
            return ["synthesis", new TokenUsage()];
          },
        );
        const ctx = createRunContext({ maxTurns: 5 });
        const resp = await makeDebate().resumeFrom({
          parentTrace: parent,
          fromStep: byStage.get(2) as string,
          override: { replace_last_user: edited },
          runner: new FakeRunner(),
          context: ctx,
        });
        expect(captured.debatersRan).toBeUndefined();
        expect(captured.judgeInput).toBe(edited);
        expect(captured.pro).toBe("arch-debate-pro output");
        expect(captured.con).toBe("arch-debate-con output");
        expect(resp.runId).toBe(ctx.runId);
        const edit = (ctx.recorder as TraceRecorder).trace.edit as Record<string, unknown>;
        expect(edit.stage).toBe(2);
      }),
      runs,
    );
  });

  it("test_debate_resume_from_unknown_step_raises", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z-]{1,20}$/), async (missing) => {
        const [parent] = parentDebateTrace();
        const noop = { ensureRecorder: () => false } as unknown as WorkflowRunner;
        await expect(
          makeDebate().resumeFrom({
            parentTrace: parent,
            fromStep: `x-${missing}`,
            override: null,
            runner: noop,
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
});
