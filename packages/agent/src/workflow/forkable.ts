// Port of continuum/agent/workflow/_forkable.py: shared helpers for Forkable workflow orchestrators.
//
// Orchestrators own one decision trace spanning their sub-agents, mark stage / branch boundaries
// with WORKFLOW_STEP records, and resume their control flow from a step (the Forkable protocol).
// segmentByMarkers maps steps to stages, resumedInput recovers a resumed stage's input, linkLineage
// stamps the forked run's parentage; branchRecorderContext / branchOutputsFromTrace serve the
// concurrent orchestrators (Parallel/Scatter/Debate).
import { pyStr } from "@shyftlabs/continuum-core";
import {
  applyOverride,
  type DecisionStep,
  type DecisionTrace,
  StepKind,
  TraceRecorder,
} from "@shyftlabs/continuum-trace";
import { pyTruthy } from "../execution/format.js";
import type { RunContext } from "../types/run-context.js";

type Dict = Record<string, unknown>;

/**
 * `[stepId -> stage index, stage index -> first snapshot-bearing step]`.
 *
 * Preferred: the WORKFLOW_STEP markers, which carry the authoritative `stage` in their decision
 * (correct even when consecutive stages reuse an agent or ran concurrently). Fallback (traces
 * without markers): boundaries at agent-name transitions. A marker's stage is used as-is.
 */
export function segmentByMarkers(
  trace: DecisionTrace,
): [Map<string, number>, Map<number, DecisionStep>] {
  const stepStage = new Map<string, number>();
  const stageFirst = new Map<number, DecisionStep>();

  if (trace.steps.some((s) => s.kind === StepKind.WORKFLOW_STEP)) {
    let cur = 0;
    for (const s of trace.steps) {
      if (s.kind === StepKind.WORKFLOW_STEP) {
        const d = s.decision;
        if (d !== null && typeof d === "object" && !Array.isArray(d) && "stage" in d) {
          cur = (d as Dict).stage as number;
        }
        stepStage.set(s.stepId, cur);
        continue;
      }
      stepStage.set(s.stepId, cur);
      if (!stageFirst.has(cur)) stageFirst.set(cur, s);
    }
    return [stepStage, stageFirst];
  }

  let stage = -1;
  let prevAgent: string | null = null;
  for (const s of trace.steps) {
    if (s.agentName !== prevAgent) {
      stage += 1;
      prevAgent = s.agentName;
      stageFirst.set(stage, s);
    }
    stepStage.set(s.stepId, stage);
  }
  return [stepStage, stageFirst];
}

/**
 * A resumed stage's input: the last user message in its first step's message checkpoint, with
 * `override` applied; falls back to the run query.
 */
export function resumedInput(
  stageFirstStep: DecisionStep | null | undefined,
  override: Dict | null | undefined,
  fallback: string,
): string {
  const snap = stageFirstStep?.messagesSnapshot ?? [];
  const edited = applyOverride(snap.length ? snap : [], override);
  for (let i = edited.length - 1; i >= 0; i--) {
    const m = edited[i] as Dict;
    if (m.role === "user") return pyStr("content" in m ? m.content : "");
  }
  return fallback;
}

/** Stamp the forked run's recorder so its trace links back to the parent. */
export function linkLineage(
  context: RunContext,
  parentTrace: DecisionTrace,
  fromStep: string,
  override: Dict | null | undefined,
  stage: number,
): void {
  const rec = context.recorder as TraceRecorder | null;
  if (rec != null) {
    rec.trace.parentRunId = parentTrace.runId;
    rec.trace.forkedFromStep = fromStep;
    rec.trace.edit = { override: override ?? null, stage };
  }
}

/**
 * `[branchContext, branchRecorder]` for one concurrent branch: an isolated RunContext
 * (`branchCopy`) with its own fresh recorder, so concurrent branches record into separate traces;
 * the orchestrator later merges them back in order with `recorder.absorb`. The recorder is null
 * when tracing is off.
 */
export function branchRecorderContext(
  context: RunContext,
  { index }: { index: number },
): [RunContext, TraceRecorder | null] {
  const branchCtx = context.branchCopy();
  const parentRec = context.recorder as TraceRecorder | null;
  if (parentRec == null) {
    branchCtx.recorder = null;
    return [branchCtx, null];
  }
  const branchRec = new TraceRecorder(`${context.runId}:b${index}`, parentRec.trace.rootAgent, "", {
    checkpoint: parentRec.checkpoint ?? false,
  });
  branchCtx.recorder = branchRec;
  return [branchCtx, branchRec];
}

/**
 * Each branch's final output text from a concurrent parent trace, keyed by stage (branch) index:
 * the last non-marker step with a truthy output in that stage segment wins.
 */
export function branchOutputsFromTrace(parentTrace: DecisionTrace): Map<number, string> {
  const [stepStage] = segmentByMarkers(parentTrace);
  const outputs = new Map<number, string>();
  for (const s of parentTrace.steps) {
    if (s.kind === StepKind.WORKFLOW_STEP) continue;
    const stage = stepStage.get(s.stepId);
    if (stage === undefined) continue;
    if (pyTruthy(s.output)) outputs.set(stage, pyStr(s.output));
  }
  return outputs;
}
