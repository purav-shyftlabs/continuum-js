// Ported from playground/data-label-clinic/approval_ui.py: the `ask` mode, an approval prompt that
// reaches the browser (finding F7), and the `queue` mode (refuse and resume).
//
// `POST /chat` is already in flight and blocked inside the tool executor when the handler runs, so
// the decision cannot come back on that connection. The browser polls `/approval/pending` on a
// SECOND request, renders what it finds and posts the answer to `/approval/decide`, which settles
// the promise the handler is parked on. The SDK's `approvalTimeout` (30s by default) keeps the open
// chat request inside browser and proxy limits; when it expires the gate fails closed.
//
// The pending map is process-local and deliberately not persisted: a restart loses in-flight
// prompts, which is correct for a demo and exactly what a durable implementation would have to fix.
import { randomUUID } from "node:crypto";
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { ToolApprovalDecision, type ToolApprovalRequest } from "@shyftlabs/continuum-tools";

interface Pending {
  request: ToolApprovalRequest;
  resolve: (decision: ToolApprovalDecision) => void;
  done: boolean;
}

const PENDING = new Map<string, Pending>();

/**
 * Park the call until the browser answers, or the SDK's timeout fires. No timeout of its own: the
 * SDK bounds this with `approvalTimeout`, denies when it expires, and aborts `signal`, which removes
 * the prompt so an unanswered one does not sit in the panel claiming to be live.
 */
export function uiApprovalHandler(
  request: ToolApprovalRequest,
  signal?: AbortSignal,
): Promise<ToolApprovalDecision> {
  const requestId = randomUUID().replaceAll("-", "").slice(0, 8);
  return new Promise<ToolApprovalDecision>((resolve, reject) => {
    const entry: Pending = { request, done: false, resolve: () => {} };
    const finish = () => {
      entry.done = true;
      PENDING.delete(requestId);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      finish();
      reject(signal?.reason ?? new DOMException("The approval was abandoned.", "AbortError"));
    };
    entry.resolve = (decision) => {
      finish();
      resolve(decision);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    PENDING.set(requestId, entry);
  });
}

/** One prompt the browser should show; arguments included: a name alone approves the name. */
export interface PendingApproval {
  request_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  agent_name: string;
  data_labels: string[];
}

/** What the browser should show right now. */
export function pendingApprovals(): PendingApproval[] {
  return [...PENDING.entries()]
    .filter(([, e]) => !e.done)
    .map(([rid, e]) => ({
      request_id: rid,
      tool_name: e.request.toolName,
      arguments: e.request.arguments,
      agent_name: e.request.agentName,
      data_labels: [...e.request.dataLabels].sort(),
    }));
}

/**
 * Resolve a waiting handler. False when there is nothing to resolve: already answered, or already
 * timed out and cleaned up.
 */
export function submitDecision(requestId: string, approved: boolean, reviewer = "ui"): boolean {
  const entry = PENDING.get(requestId);
  if (entry === undefined || entry.done) return false;
  entry.resolve(
    new ToolApprovalDecision({
      approved,
      reviewer,
      reason: approved ? null : "A reviewer declined this action.",
    }),
  );
  return true;
}

// ── refuse-and-resume: the queue ─────────────────────────────────────────────────────────────
//
// Keyed by (tool, arguments) rather than by request id: the second turn is a different run asking
// the same question. The SDK deliberately remembers nothing between runs (a cached approval could
// authorise an execution nobody saw), so the app supplies the memory and decides its rules.

interface Queued {
  tool_name: string;
  arguments: Record<string, unknown>;
  data_labels: string[];
  decided: boolean | null;
  reviewer: string | null;
}

const QUEUE = new Map<string, Queued>();

function queueKey(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}::${pyJsonDumps(args, { sortKeys: true })}`;
}

/** Defer on the first ask; honour the answer on a later one. Returns immediately either way. */
export async function queueApprovalHandler(
  request: ToolApprovalRequest,
): Promise<ToolApprovalDecision> {
  const key = queueKey(request.toolName, request.arguments);
  const entry = QUEUE.get(key);
  if (entry !== undefined && entry.decided !== null) {
    const approved = entry.decided;
    QUEUE.delete(key); // one answer authorises one execution, not a standing permit
    return new ToolApprovalDecision({
      approved,
      reviewer: entry.reviewer,
      reason: approved ? null : "A reviewer declined this action.",
    });
  }
  if (entry === undefined) {
    QUEUE.set(key, {
      tool_name: request.toolName,
      arguments: request.arguments,
      data_labels: [...request.dataLabels].sort(),
      decided: null,
      reviewer: null,
    });
  }
  return new ToolApprovalDecision({
    approved: false,
    deferred: true,
    reason: "Queued for a reviewer. Ask again once it has been answered.",
  });
}

/** Calls parked by `queue` mode, waiting for someone to answer. */
export function queuedApprovals(): Array<Omit<Queued, "reviewer"> & { key: string }> {
  return [...QUEUE.entries()].map(([key, v]) => ({
    key,
    tool_name: v.tool_name,
    arguments: v.arguments,
    data_labels: v.data_labels,
    decided: v.decided,
  }));
}

/** Answer a queued call; the next turn asking the same thing acts on it. */
export function answerQueued(key: string, approved: boolean, reviewer = "ui"): boolean {
  const entry = QUEUE.get(key);
  if (entry === undefined) return false;
  entry.decided = approved;
  entry.reviewer = reviewer;
  return true;
}
