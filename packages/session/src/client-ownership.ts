// SessionClient's ownership gate (continuum/session/client.py). A session id names storage; it does
// not authorize. Every door (AgentRunner, LLMClient.achat) funnels through the SessionClient, so
// the check lives there and covers whatever door is added next.
import { logId, logOpts, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import { internals, logger } from "./client-support.js";
import type { SessionConfig } from "./config.js";
import { SessionOwnershipError } from "./exceptions.js";
import { describe as describeOwnershipProblem, evaluateOwnership } from "./ownership.js";
import { getPrincipal } from "./principal.js";
import type { SessionMetadata } from "./types.js";

/** The SessionClient members the gate reads. */
export interface OwnershipHost {
  readonly config: SessionConfig;
  readonly persistenceDegraded: boolean;
  _call(method: "getSessionMetadata", sessionId: string): Promise<SessionMetadata | null>;
}

/**
 * The recorded owner, and whether that answer is unverifiable: a failed or degraded store makes
 * every session look unowned, which must not be mistaken for "nobody owns this".
 */
async function storedOwner(
  host: OwnershipHost,
  sessionId: string,
): Promise<[string | null, boolean]> {
  let metadata: SessionMetadata | null;
  try {
    metadata = await host._call("getSessionMetadata", sessionId);
  } catch (e) {
    logger.debug("Ownership lookup failed for %s: %s", logId(sessionId), pyStr(e));
    return [null, true];
  }
  if (metadata === null) return [null, host.persistenceDegraded];
  return [metadata.userId, false];
}

/** Count ownership findings so 'audit' mode can be measured. Best-effort. */
function emitOwnershipMetric(problem: string, refused: boolean): void {
  try {
    const collector = internals.getMetricsCollector();
    collector.increment(`session_ownership_${problem}`);
    if (refused) collector.increment("session_ownership_refused");
  } catch {
    // metrics are best-effort
  }
}

/**
 * Refuse the operation when this caller does not own the session. Throws only under
 * `session_ownership='enforce'`; 'open' and 'audit' report the finding and continue. With no
 * principal bound and none required nothing can be refused, so the owner is not even read.
 */
export async function requireOwnership(
  host: OwnershipHost,
  sessionId: string,
  operation: string,
): Promise<void> {
  const cfg = host.config;
  if (!sessionId || (getPrincipal() === null && !cfg.require_principal)) return;
  const [owner, unverifiable] = await storedOwner(host, sessionId);
  const check = evaluateOwnership({
    storedUserId: owner,
    principal: getPrincipal(),
    mode: cfg.session_ownership,
    requirePrincipal: cfg.require_principal,
    unverifiable,
  });
  if (check.clean) return;
  const problem = check.problem || "unknown";
  emitOwnershipMetric(problem, !check.allowed);
  if (!check.allowed) {
    // Never names the stored owner: that would turn the refusal into an identity oracle.
    throw new SessionOwnershipError(describeOwnershipProblem(problem, sessionId), { sessionId });
  }
  const log = cfg.session_ownership === "audit" ? logger.warning : logger.debug;
  log.call(
    logger,
    "Session ownership check would have refused %s on session %s (%s); allowed because session_ownership=%s.",
    operation,
    pyRepr(sessionId),
    problem,
    pyRepr(cfg.session_ownership),
    logOpts({ extra: { session_id: sessionId, ownership_problem: problem } }),
  );
}
