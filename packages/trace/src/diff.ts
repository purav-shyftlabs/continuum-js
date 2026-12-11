// Trace diff (continuum.agent.trace.diff): align two runs by position and surface what changed.
import { pyDeepEqual } from "@shyftlabs/continuum-core";
import type { DecisionStep, DecisionTrace, TraceMetrics } from "./types.js";

/** One step as shown in a diff. */
export interface StepView {
  step_id: string;
  kind: string;
  decision: unknown;
  output: unknown;
}

/** One positional step difference. */
export type StepDiff =
  | { index: number; kind: "added"; after: StepView }
  | { index: number; kind: "removed"; before: StepView }
  | { index: number; kind: "changed"; before: StepView; after: StepView };

/** The result of {@link diffTraces} (snake_case, as Python returns it). */
export interface TraceDiff {
  run_a: string;
  run_b: string;
  final_response: { changed: boolean; before: string; after: string };
  metrics: { before: TraceMetrics; after: TraceMetrics };
  steps_changed: number;
  step_diffs: StepDiff[];
}

const view = (s: DecisionStep): StepView => ({
  step_id: s.stepId,
  kind: s.kind,
  decision: s.decision,
  output: s.output,
});

/** Structured diff of two traces (`a` = before, `b` = after). */
export function diffTraces(a: DecisionTrace, b: DecisionTrace): TraceDiff {
  const stepDiffs: StepDiff[] = [];
  for (let i = 0; i < Math.max(a.steps.length, b.steps.length); i++) {
    const sa = a.steps[i];
    const sb = b.steps[i];
    if (!sa && sb) stepDiffs.push({ index: i, kind: "added", after: view(sb) });
    else if (!sb && sa) stepDiffs.push({ index: i, kind: "removed", before: view(sa) });
    else if (
      sa &&
      sb &&
      (sa.kind !== sb.kind ||
        !pyDeepEqual(sa.decision, sb.decision) ||
        !pyDeepEqual(sa.output, sb.output))
    ) {
      stepDiffs.push({ index: i, kind: "changed", before: view(sa), after: view(sb) });
    }
  }
  return {
    run_a: a.runId,
    run_b: b.runId,
    final_response: {
      changed: a.finalResponse !== b.finalResponse,
      before: a.finalResponse,
      after: b.finalResponse,
    },
    metrics: { before: a.metrics(), after: b.metrics() },
    steps_changed: stepDiffs.length,
    step_diffs: stepDiffs,
  };
}
