// Port of continuum/session/ownership.py: the pure decision whether a caller may touch a session.
//
// Rule order (security-critical):
//   no principal, none required  -> allow    (capability access; decided first so the caller
//                                             never needs to read the stored owner)
//   ownership unverifiable       -> problem  (degraded store: cannot tell, so do not guess)
//   no stored owner              -> allow    (nothing to protect)
//   no principal, one required   -> problem
//   principal != stored owner    -> problem
// Only `enforce` refuses; `open` and `audit` differ in how loudly the client reports.
import { pyReprStr } from "@shyftlabs/continuum-core";

export type OwnershipMode = "open" | "audit" | "enforce";

// Stable problem codes: attached to log records and metrics.
export const MISMATCH = "principal_mismatch";
export const NO_PRINCIPAL = "no_principal_bound";
export const UNVERIFIABLE = "ownership_unverifiable";

/** The outcome of one evaluation. Below `enforce` an access can be allowed and problematic. */
export class OwnershipCheck {
  readonly allowed: boolean;
  readonly problem: string | null;

  constructor(allowed: boolean, problem: string | null = null) {
    this.allowed = allowed;
    this.problem = problem;
    Object.freeze(this);
  }

  /** True when the access raised no concern at all. */
  get clean(): boolean {
    return this.allowed && this.problem === null;
  }
}

/** Arguments of {@link evaluateOwnership} (Python keyword-only arguments). */
export interface EvaluateOwnershipOptions {
  /** Owner recorded with the session; null means unowned. */
  storedUserId: string | null | undefined;
  /** Verified caller identity; null means none was asserted. */
  principal: string | null | undefined;
  mode?: OwnershipMode;
  /** Treat an unasserted identity as a problem. */
  requirePrincipal?: boolean;
  /** The stored owner could not be read (degraded persistence). */
  unverifiable?: boolean;
}

/** Decide whether this caller may touch this session. */
export function evaluateOwnership({
  storedUserId,
  principal,
  mode = "open",
  requirePrincipal = false,
  unverifiable = false,
}: EvaluateOwnershipOptions): OwnershipCheck {
  const problem = findProblem(
    storedUserId ?? null,
    principal ?? null,
    requirePrincipal,
    unverifiable,
  );
  if (problem === null) return new OwnershipCheck(true);
  return new OwnershipCheck(mode !== "enforce", problem);
}

function findProblem(
  storedUserId: string | null,
  principal: string | null,
  requirePrincipal: boolean,
  unverifiable: boolean,
): string | null {
  if (principal === null && !requirePrincipal) return null;
  if (unverifiable) return UNVERIFIABLE;
  if (storedUserId === null) return null;
  if (principal === null) return NO_PRINCIPAL;
  if (principal !== storedUserId) return MISMATCH;
  return null;
}

/** A refusal message for `problem`. Never names the stored owner (no identity oracle). */
export function describe(problem: string, sessionId: string): string {
  const sid = pyReprStr(sessionId);
  if (problem === MISMATCH) {
    return (
      `session_id=${sid} belongs to a different principal. ` +
      "A session id names storage; it is not authorization on its own."
    );
  }
  if (problem === NO_PRINCIPAL) {
    // Names the Python API for cross-language log parity; in TS it is bindPrincipal().
    return (
      `session_id=${sid} is owned, but no principal was bound for ` +
      "this call. Bind the caller's verified identity with " +
      "continuum.session.bind_principal() at your auth boundary."
    );
  }
  if (problem === UNVERIFIABLE) {
    return (
      `ownership of session_id=${sid} could not be verified ` +
      "because session persistence is degraded. Refusing rather than " +
      "assuming the session is unowned."
    );
  }
  return `session_id=${sid} failed the ownership check (${problem}).`;
}
