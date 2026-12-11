// Port of continuum/agent/interfaces/forkable.py: the resume protocol for workflow orchestrators.
//
// `runner.fork` knows how to resume a single agent loop (and a handoff chain). Workflow
// orchestrators (Sequential, Router, Loop, ...) have their own control flow, so they cannot be
// resumed by replaying one loop. Each opts in by implementing Forkable: given the parent trace and
// the step to resume from, it re-runs its own control flow forward from that point with the edit
// applied. `runner.fork` detects a Forkable orchestrator and delegates to `resumeFrom`.
import type { DecisionTrace } from "@shyftlabs/continuum-trace";
import type { AgentRunner } from "../runner/index.js";
import type { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";

/** Arguments of {@link Forkable.resumeFrom} (Python keyword-only arguments). */
export interface ResumeFromOptions {
  parentTrace: DecisionTrace;
  fromStep: string;
  override: Record<string, unknown> | null;
  /** The `AgentRunner` driving the fork. */
  runner: AgentRunner;
  context: RunContext;
}

/** A workflow orchestrator that can resume its control flow from a step. */
export interface Forkable {
  /**
   * Re-run this orchestrator forward from `fromStep`, applying `override`.
   *
   * Implementations replay/skip work up to the step's position (reusing the parent trace), apply
   * the edit, run the remaining control flow, and record a new trace on `context` whose
   * `parent_run_id`/`forked_from_step` link back to the parent run. The parent run is never mutated.
   */
  resumeFrom(options: ResumeFromOptions): Promise<AgentResponse>;
}

/** Python `isinstance(x, Forkable)` for the runtime-checkable protocol: has a `resumeFrom` method. */
export function isForkable(x: unknown): x is Forkable {
  return typeof (x as { resumeFrom?: unknown } | null)?.resumeFrom === "function";
}
