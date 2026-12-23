// TS-only: pause a run when an approval handler defers (AgentConfig.interruptOnDefer) and answer the
// paused calls on resume. Per-run bookkeeping lives in WeakMaps keyed by the RunContext, so no
// context, session or trace format changes. Every failure path still denies: only an explicit
// `approved: true` decision given to `AgentRunner.resume` lets a paused call run.
import { ToolApprovalDecision, ToolApprovalSettings } from "@shyftlabs/continuum-tools";
import { buildApprovalSettings } from "./approval.js";
import type { BaseAgent } from "./base.js";
import type { RunContext } from "./types/run-context.js";

/** A tool call a run paused on, waiting for a person's decision. */
export interface PendingToolCall {
  /** The model's tool call id: key the decision passed to `AgentRunner.resume` by it. */
  id: string;
  /** Tool name as the model called it (namespaced for MCP tools). */
  toolName: string;
  /** The arguments the model proposed. */
  arguments: Record<string, unknown>;
}

/** A person's answer to one paused tool call. Anything but `approved: true` denies. */
export interface ToolCallDecision {
  approved: boolean;
  /** Shown to the model on a denial, and logged on approval. */
  reason?: string | null;
  reviewer?: string | null;
}

/** Decisions for a paused run, keyed by tool call id. A pending call with no entry is denied. */
export type ResumeDecisions = Record<string, ToolCallDecision>;

// Runs that may pause (run(), runStream(), their handoff targets and top-level Sequential steps)
// and the calls deferred so far.
const deferredByRun = new WeakMap<RunContext, PendingToolCall[]>();
// Decisions given to resume(), consulted by the gate instead of the handler.
const decidedByRun = new WeakMap<RunContext, Map<string, ToolApprovalDecision>>();

/** @internal Let this run pause on a deferred approval. */
export function allowInterrupts(context: RunContext): void {
  deferredByRun.set(context, []);
}

// A handoff target's context -> its parent's, so a pause can carry the target's taint up.
const parentByRun = new WeakMap<RunContext, RunContext>();

/** @internal A handoff target's run may pause when its parent's may. */
export function inheritInterrupts(parent: RunContext, child: RunContext): void {
  if (!deferredByRun.has(parent)) return;
  deferredByRun.set(child, []);
  parentByRun.set(child, parent);
}

/** @internal Taint every parent of a pausing handoff target with what it read (resume restores the root's). */
export function shareTaintUp(context: RunContext): void {
  for (let p = parentByRun.get(context); p !== undefined; p = parentByRun.get(p)) {
    p.taint(...context.dataLabels);
  }
}

/** @internal Run `fn` with pauses off for this context (a nested workflow keeps APPROVAL PENDING). */
export async function withoutInterrupts<T>(context: RunContext, fn: () => Promise<T>): Promise<T> {
  const list = deferredByRun.get(context);
  deferredByRun.delete(context);
  try {
    return await fn();
  } finally {
    if (list !== undefined) deferredByRun.set(context, list);
  }
}

/** @internal True when a call was deferred since the last drain. */
export function hasDeferred(context: RunContext): boolean {
  return (deferredByRun.get(context)?.length ?? 0) > 0;
}

/** @internal Remove and return the calls deferred since the last drain. */
export function takeDeferred(context: RunContext): PendingToolCall[] {
  const list = deferredByRun.get(context);
  if (list === undefined || list.length === 0) return [];
  return list.splice(0, list.length);
}

/** @internal Answer these tool call ids from resume decisions instead of asking the handler. */
export function presetDecisions(
  context: RunContext,
  decisions: Map<string, ToolApprovalDecision>,
): void {
  decidedByRun.set(context, decisions);
}

/**
 * The approval settings for one tool call: the agent's own, answered from a resume decision when
 * one exists for `toolCallId`, or wrapped to note a deferral when the run may pause.
 */
export function approvalForCall(
  agent: BaseAgent,
  context: RunContext,
  toolCallId: string,
): ToolApprovalSettings | null {
  const base = buildApprovalSettings(agent);
  if (base === null) return null;
  const preset = decidedByRun.get(context)?.get(toolCallId);
  const settings = (handler: ToolApprovalSettings["handler"]): ToolApprovalSettings =>
    new ToolApprovalSettings({
      tools: base.tools,
      handler,
      timeout: base.timeout,
      agentName: base.agentName,
    });
  if (preset !== undefined) return settings(async () => preset);
  const handler = base.handler;
  const deferred = deferredByRun.get(context);
  if (!agent.config.interruptOnDefer || handler === null || deferred === undefined) return base;
  return settings(async (request, signal) => {
    const decision = await handler(request, signal);
    // A decision that arrives after the gate gave up (timed out: denied) is not a pause.
    // A forged decision that is both approved and deferred ran the tool: it is not a pause.
    const paused = decision instanceof ToolApprovalDecision && decision.deferred;
    if (paused && !decision.approved && !signal?.aborted) {
      deferred.push({ id: toolCallId, toolName: request.toolName, arguments: request.arguments });
    }
    return decision;
  });
}

/** Turn a caller's decision into a gate decision; malformed input denies. */
export function toGateDecision(d: ToolCallDecision | undefined): ToolApprovalDecision {
  if (d === null || typeof d !== "object") {
    return new ToolApprovalDecision({
      approved: false,
      reason: "No decision was given for this call.",
    });
  }
  const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  return new ToolApprovalDecision({
    approved: d.approved === true,
    reviewer: text(d.reviewer),
    reason: text(d.reason),
  });
}
