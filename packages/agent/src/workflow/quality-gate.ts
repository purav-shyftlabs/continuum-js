// Port of continuum/agent/workflow/_quality_gate.py: the System One fast path for the reflection and
// supervised quality gates.
//
// With verdictMode "system_one_classifier" a System One classifier is asked whether a draft fully
// answers its request before the LLM judge is. The classifier may only *approve*: P(pass) at or
// above the threshold passes the draft with no judge call. Anything else (a lower P, a backend
// error, the kill switch) returns null and the LLM judge decides exactly as without the classifier.
// validateGateSettings and VERDICT_MODES live in config.ts (config must not import the workflow).
import { getLogger, pyFloatRepr } from "@shyftlabs/continuum-core";
import {
  BinaryQuestion,
  classify,
  SystemOneError,
  systemOneDisabled,
} from "@shyftlabs/continuum-system-one";

export { VERDICT_MODES, validateGateSettings } from "../config.js";

const logger = getLogger("continuum.agent.workflow._quality_gate");

/** How a quality gate reaches its verdict. */
export type VerdictMode = "llm" | "system_one_classifier";

// The true-criterion is a statement, so a local NLI backend has something a premise can entail.
/** The question the gate asks: does `draft` fully and correctly answer `request`? */
export const QUALITY_QUESTION: BinaryQuestion = new BinaryQuestion({
  instructions: "Judging by `draft`, does it fully and correctly answer `request`?",
  true_criteria:
    "The draft fully and correctly answers the request: every part asked for is " +
    "present, the facts are right, and any requested format or length is followed.",
  false_criteria:
    "The draft misses part of the request, contains a factual error, ignores the " +
    "requested format or length, is cut off, refuses, or answers a different question.",
});

/** Options of {@link systemOneApproves}. */
export interface SystemOneApprovesOptions {
  seam: string;
  request: string;
  draft: string;
  backend: string | null;
  threshold: number;
  /** A task-specific checklist, sent alongside the request when there is one. */
  reviewCriteria?: string | null;
}

/**
 * P(pass) when the classifier confidently approves `draft`, else null. Null means "let the LLM
 * judge decide": P(pass) was below `threshold`, the classifier failed, or SYSTEM_ONE_DISABLED is set.
 */
export async function systemOneApproves(o: SystemOneApprovesOptions): Promise<number | null> {
  if (systemOneDisabled()) {
    logger.info("%s quality gate decided_by=legacy (SYSTEM_ONE_DISABLED)", o.seam);
    return null;
  }
  const state: Record<string, string> = { request: o.request, draft: o.draft };
  if (o.reviewCriteria) state.review_criteria = o.reviewCriteria;
  let resp: Awaited<ReturnType<typeof classify>>;
  try {
    resp = await classify(state, { passes: QUALITY_QUESTION }, { spec: o.backend });
  } catch (e) {
    if (!(e instanceof SystemOneError)) throw e;
    logger.warning(
      "%s: System One quality check failed (%s); using the LLM judge",
      o.seam,
      (e as Error).name,
    );
    return null;
  }
  const pPass = resp.binary("passes").probability;
  const approved = pPass >= o.threshold;
  logger.info(
    "%s quality gate decided_by=system_one backend=%s p_pass=%.3f threshold=%s -> %s",
    o.seam,
    resp.provenance.backend,
    pPass,
    pyFloatRepr(o.threshold),
    approved ? "pass" : "ask the LLM judge",
  );
  return approved ? pPass : null;
}
