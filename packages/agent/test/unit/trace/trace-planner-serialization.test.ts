// Ported from tests/unit/agent/trace/test_trace_planner_serialization.py @ continuum 2.1.0 (fa2f7de)
// The plan embedded in the planner's stage-0 marker survives the Redis store's JSON round trip
// (`json.dumps(trace.to_dict())` -> `DecisionTrace.from_dict(json.loads(...))`). Plans are generated.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { DecisionTrace, StepKind, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BaseAgent, createRunContext } from "../../../src/index.js";
import { PlannerAgent } from "../../../src/workflow/index.js";
import { text } from "../workflow/fake-runner.js";

const planStep = fc.record({
  agent: fc.constantFrom("worker"),
  task: text,
  step: fc.integer({ min: 1, max: 99 }),
});

describe("test_trace_planner_serialization", () => {
  it("test_planner_plan_marker_survives_json_roundtrip", () => {
    const planner = new PlannerAgent({
      name: "planner",
      agents: [new BaseAgent({ name: "worker", instructions: "do the step" })],
    });
    fc.assert(
      fc.property(fc.array(planStep, { minLength: 1, maxLength: 5 }), (planSteps) => {
        const ctx = createRunContext({ maxTurns: 5 });
        ctx.recorder = new TraceRecorder(ctx.runId, "planner", "achieve the goal", {
          checkpoint: true,
        });
        planner.recordPlanMarker(ctx, planSteps);
        const blob = pyJsonDumps((ctx.recorder as TraceRecorder).trace.toDict());
        const restored = DecisionTrace.fromDict(JSON.parse(blob));
        const markers = restored.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
        expect(markers.length).toBeGreaterThan(0);
        const decision = markers[0]?.decision as Record<string, unknown>;
        expect(decision.stage).toBe(0);
        expect(decision.plan).toEqual(planSteps);
      }),
      { numRuns: 25 },
    );
  });
});
