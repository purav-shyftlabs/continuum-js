// Port of continuum/temporal/workflows/agent_workflow.py: all AgentWorkflow logic (signals, queries,
// run and the step handlers) in a pure class. `agent-workflow.ts` binds it to Temporal; unit tests
// drive it directly with a fake runtime (Python's tests used `AgentWorkflow.__new__`).
import { pyJsonDumps, pyRepr, pyStr, pyStrip } from "@shyftlabs/continuum-core";
import type { ActivityOptions } from "@temporalio/workflow";
import {
  AgentActivityParams,
  AgentActivityResult,
  type AgentStep,
  ApprovalDecision,
  type ApprovalStep,
  type ConditionalStep,
  isAuthorized,
  NotificationParams,
  type ParallelStep,
  parseStep,
  type WorkflowInput,
  WorkflowResult,
  type WorkflowStep,
} from "../types/models.js";
import {
  errText,
  hex12,
  NO_RUNTIME,
  type WorkflowLogger,
  type WorkflowRuntime,
} from "./runtime.js";

/** Condition-agent answers that take the `if_true` branch (after strip + lower). */
export const TRUTHY_CONDITIONS: ReadonlySet<string> = new Set([
  "true",
  "yes",
  "1",
  "approved",
  "continue",
]);

/** Whether a condition agent's answer takes the `if_true` branch. */
export function takesTrueBranch(content: string | null | undefined): boolean {
  return TRUTHY_CONDITIONS.has(pyStrip(content || "").toLowerCase());
}

/**
 * `_last_output` after a parallel step: `first_success` (first non-error content, else unchanged),
 * `structured` (`json.dumps` keyed by agent, repeated keys suffixed _1, _2, ...) or, for any other
 * strategy, the non-empty contents joined by blank lines.
 */
export function mergeParallelResults(
  strategy: string,
  results: readonly AgentActivityResult[],
  lastOutput: string,
): string {
  if (strategy === "first_success") {
    return results.find((r) => r.status !== "error")?.content ?? lastOutput;
  }
  if (strategy === "structured") {
    // A Map keeps insertion order; a JS object would move integer-like keys first.
    const parts = new Map<string, string>();
    results.forEach((r, i) => {
      const agentKey = r.agents_used.length > 0 ? (r.agents_used[0] as string) : `agent-${i}`;
      let uniqueKey = agentKey;
      for (let suffix = 1; parts.has(uniqueKey); suffix++) uniqueKey = `${agentKey}_${suffix}`;
      parts.set(uniqueKey, r.content);
    });
    return `{${[...parts].map(([k, v]) => `${pyJsonDumps(k)}: ${pyJsonDumps(v)}`).join(", ")}}`;
  }
  return results
    .map((r) => r.content)
    .filter(Boolean)
    .join("\n\n");
}

/** An ad-hoc tool approval, by request_id. */
interface ToolApprovalEntry {
  request_id: string;
  workflow_id: string;
  description: string;
  context: string;
  approvers: string[];
  status: string;
  decided_by: string | null;
  reason: string | null;
}

/** Python `type(x).__name__` for a signal payload. */
function pyTypeName(v: unknown): string {
  if (v == null) return "NoneType";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  return Array.isArray(v) ? "list" : "dict";
}

/** State and logic of the generic declarative-step workflow. */
export class AgentWorkflowState {
  status = "running";
  currentStepIndex = 0;
  totalSteps = 0;
  stepResults: AgentActivityResult[] = [];
  approvalDecisions: ApprovalDecision[] = [];
  /** What reviewers read: planned approval steps and ad-hoc tool approvals. */
  pendingApprovals: Record<string, unknown>[] = [];
  /** Ad-hoc tool approvals by request_id; where their decisions are recorded and read back. */
  toolApprovals: Map<string, ToolApprovalEntry> = new Map();
  cancelled = false;
  pendingDecision: ApprovalDecision | null = null;
  injectedInput: unknown = null;
  lastOutput = "";
  unauthorizedAttempts: Record<string, unknown>[] = [];
  private readonly rt: WorkflowRuntime;
  private readonly logger: WorkflowLogger;

  constructor(runtime: Partial<WorkflowRuntime> = {}) {
    this.rt = { ...NO_RUNTIME, ...runtime };
    this.logger = this.rt.logger;
  }

  // ------------------------------------------------------------------ signals

  /**
   * Human submits approval/rejection. Serves both approval paths: a decision naming a pending tool
   * approval is resolved here; anything else is left for the planned approval step. An unusable
   * payload is logged and dropped, never thrown: a throwing handler fails the activation forever.
   */
  submitApproval(payload?: unknown): void {
    const parsed = ApprovalDecision.safeParse(payload);
    if (!parsed.success) {
      this.logger.warning(
        'Ignoring a submit_approval signal carrying %s instead of an ApprovalDecision. The Data field was probably empty — send {"request_id": ..., "decision": "approved"|"rejected", "decided_by": ...}. Any pending approval is still answerable.',
        pyTypeName(payload),
      );
      return;
    }
    if (this.resolveToolApproval(parsed.data)) return;
    this.pendingDecision = parsed.data;
  }

  /** Match a decision to a pending tool approval; true if it was ours (accepted or refused). */
  resolveToolApproval(decision: ApprovalDecision): boolean {
    const entry = this.toolApprovals.get(decision.request_id);
    if (entry === undefined) return false;
    // Same allow-list rule as a planned approval step, through the same function.
    const step = { description: entry.description, approvers: entry.approvers };
    if (!isAuthorized(step, decision)) {
      // Names the actor, never the roster: the roster is the list of people to impersonate.
      this.logger.warning(
        "Unauthorized tool-approval attempt by '%s' for request '%s': not one of the %d configured approvers. Discarded; the request stays pending.",
        decision.decided_by,
        decision.request_id,
        entry.approvers.length,
      );
      return true;
    }
    entry.status = decision.decision;
    entry.decided_by = decision.decided_by;
    entry.reason = decision.reason;
    this.approvalDecisions.push(decision);
    this.dropPending(decision.request_id);
    return true;
  }

  /** Register an approval request raised from inside a tool call; idempotent on request_id. */
  requestToolApproval(info: unknown): void {
    const i = (info !== null && typeof info === "object" ? info : {}) as Record<string, unknown>;
    const requestId = pyStr(i.request_id || "");
    if (!requestId || this.toolApprovals.has(requestId)) return;
    const entry: ToolApprovalEntry = {
      request_id: requestId,
      workflow_id: this.rt.workflowId(),
      description: pyStr(i.description || ""),
      // The tool's arguments: what the reviewer actually approves.
      context: pyStr(i.context || ""),
      approvers: [...((i.approvers || []) as Iterable<string>)],
      status: "pending",
      decided_by: null,
      reason: null,
    };
    this.toolApprovals.set(requestId, entry);
    const { request_id, workflow_id, description, context, approvers } = entry;
    this.pendingApprovals.push({ request_id, workflow_id, description, context, approvers });
  }

  cancelWorkflow(): void {
    this.cancelled = true;
  }

  /** Stored, never read (Python parity). */
  injectInput(data: unknown): void {
    this.injectedInput = data;
  }

  // ------------------------------------------------------------------ queries

  getStatus(): Record<string, unknown> {
    return {
      status: this.status,
      current_step_index: this.currentStepIndex,
      total_steps: this.totalSteps,
      completed_steps: this.stepResults.length,
      cancelled: this.cancelled,
      unauthorized_attempts: [...this.unauthorizedAttempts],
    };
  }

  /** `unknown` for an id never registered, so a lost id never reads as permission. */
  getApprovalDecision(requestId: string): Record<string, unknown> {
    const entry = this.toolApprovals.get(requestId);
    if (entry === undefined) return { status: "unknown" };
    if (entry.status === "pending") return { status: "pending" };
    return { status: entry.status, decided_by: entry.decided_by, reason: entry.reason };
  }

  getPendingApprovals(): Record<string, unknown>[] {
    return [...this.pendingApprovals];
  }

  // ------------------------------------------------------------------ run

  async run(input: WorkflowInput): Promise<WorkflowResult> {
    this.lastOutput = input.initial_input;
    this.totalSteps = input.steps.length;

    // Validate every step before executing any. (Python's outer "Workflow step validation error"
    // handler cannot fire here: iterating a parsed list does not throw.)
    for (const [i, stepDict] of input.steps.entries()) {
      try {
        parseStep(stepDict);
      } catch (e) {
        this.status = "failed";
        return WorkflowResult.parse({
          status: "failed",
          content: null,
          step_results: [],
          error: `Step ${i} validation failed: ${errText(e)}`,
        });
      }
    }

    try {
      for (const [idx, stepDict] of input.steps.entries()) {
        if (this.cancelled) {
          this.status = "cancelled";
          return this.result("cancelled");
        }
        this.currentStepIndex = idx;
        const step = parseStep(stepDict);
        if (step.type === "approval") {
          if (!(await this.runApprovalStep(step, idx))) {
            // parity: quirk (a), a cancel during the wait leaves "waiting_for_approval" → "rejected".
            const final = ["timed_out", "cancelled"].includes(this.status)
              ? this.status
              : "rejected";
            this.status = final;
            return this.result(final);
          }
        } else {
          await this.runStep(step, input);
        }
      }
      this.status = "completed";
      return this.result("completed");
    } catch (e) {
      if (this.rt.isCancellation(e)) throw e;
      this.status = "failed";
      return this.result("failed", errText(e));
    }
  }

  private result(status: string, error: string | null = null): WorkflowResult {
    return WorkflowResult.parse({
      status,
      content: this.lastOutput || null,
      step_results: this.stepResults,
      approval_decisions: this.approvalDecisions,
      error,
    });
  }

  /** Agent, parallel, conditional and wait steps (approval steps are handled by the caller). */
  private async runStep(step: WorkflowStep, wf: WorkflowInput): Promise<void> {
    if (step.type === "agent") await this.runAgentStep(step, wf);
    else if (step.type === "parallel") await this.runParallelStep(step, wf);
    else if (step.type === "conditional") await this.runConditionalStep(step, wf);
    else if (step.type === "wait") await this.rt.sleep(step.duration_seconds * 1000);
  }

  /** One `run_agent_activity` call with explicit retry backoff. `retries=0` is unlimited. */
  private async agentActivity(
    agentName: string,
    input: string,
    opts: { timeout: number; retries: number; metadata: Record<string, unknown> },
    wf: WorkflowInput,
  ): Promise<AgentActivityResult> {
    const options: ActivityOptions = {
      startToCloseTimeout: opts.timeout * 1000,
      retry: {
        maximumAttempts: opts.retries,
        initialInterval: "1s",
        backoffCoefficient: 2.0,
        maximumInterval: "60s",
      },
      heartbeatTimeout: "60s",
    };
    const params = AgentActivityParams.parse({
      agent_name: agentName,
      input,
      session_id: wf.session_id,
      user_id: wf.user_id,
      metadata: opts.metadata,
    });
    return AgentActivityResult.parse(
      await this.rt.executeActivity("run_agent_activity", params, options),
    );
  }

  private async runAgentStep(step: AgentStep, wf: WorkflowInput): Promise<void> {
    const result = await this.agentActivity(
      step.agent_name,
      step.input || this.lastOutput,
      step,
      wf,
    );
    this.stepResults.push(result);
    if (result.content) this.lastOutput = result.content;
  }

  /** Returns true if approved, false if rejected, timed out or cancelled. */
  async runApprovalStep(step: ApprovalStep, stepIndex: number): Promise<boolean> {
    const requestId = `approval-${hex12(this.rt)}`;
    const approvalInfo = {
      request_id: requestId,
      workflow_id: this.rt.workflowId(),
      step_index: stepIndex,
      description: step.description,
      context: this.lastOutput,
      approvers: step.approvers,
      timeout: step.timeout,
    };
    this.pendingApprovals.push(approvalInfo);

    // A failed notification must not block the workflow. parity: quirk (i), default retry policy.
    try {
      await this.rt.executeActivity(
        "send_notification_activity",
        NotificationParams.parse({ type: "approval_required", payload: approvalInfo }),
        { startToCloseTimeout: 30_000 },
      );
    } catch (e) {
      if (this.rt.isCancellation(e)) throw e;
      this.logger.warning(
        "Notification activity failed for approval %s: %s. Workflow continues without notification.",
        requestId,
        errText(e),
      );
    }

    this.status = "waiting_for_approval";
    this.pendingDecision = null;

    // Wait for a VALID decision or the timeout: a mismatched or unauthorized signal is discarded and
    // the wait goes on, so a bad signal can neither resolve the step nor consume its budget.
    const start = this.rt.now();
    let decision: ApprovalDecision;
    while (true) {
      const remaining = step.timeout - (this.rt.now() - start) / 1000;
      const woke =
        remaining > 0 &&
        (await this.rt.condition(
          () => this.pendingDecision !== null || this.cancelled,
          remaining * 1000,
        ));
      if (!woke) {
        this.dropPending(requestId);
        this.status = "timed_out";
        return false;
      }
      if (this.cancelled) return false;

      const candidate = this.takePendingDecision();
      if (candidate === null) continue;

      if (candidate.request_id !== requestId) {
        this.logger.warning(
          "Approval decision request_id mismatch: expected '%s', got '%s'. Ignoring mismatched decision.",
          requestId,
          candidate.request_id,
        );
        continue;
      }
      if (!isAuthorized(step, candidate)) {
        this.logger.warning(
          "Unauthorized approval attempt by '%s' for request '%s': not in approvers %s. Ignoring.",
          candidate.decided_by,
          requestId,
          pyRepr(step.approvers),
        );
        this.unauthorizedAttempts.push({
          request_id: requestId,
          decided_by: candidate.decided_by,
          decision: candidate.decision,
        });
        continue;
      }
      decision = candidate;
      break;
    }

    this.dropPending(requestId);
    this.approvalDecisions.push(decision);
    this.status = "running";
    // parity: quirk (c), an escalated decision is authorized but not approved.
    return decision.decision === "approved";
  }

  /** Run several agents concurrently (fail-fast, like asyncio.gather) and merge their results. */
  private async runParallelStep(step: ParallelStep, wf: WorkflowInput): Promise<void> {
    const results = await Promise.all(
      step.agents.map((a) => this.agentActivity(a.agent_name, a.input || this.lastOutput, a, wf)),
    );
    this.stepResults.push(...results);

    this.lastOutput = mergeParallelResults(step.merge_strategy, results, this.lastOutput);
  }

  /** Run the condition agent, then the `if_true` or `if_false` branch. */
  private async runConditionalStep(step: ConditionalStep, wf: WorkflowInput): Promise<void> {
    const cond = await this.agentActivity(
      step.condition_agent,
      step.condition_input || this.lastOutput,
      step,
      wf,
    );
    this.stepResults.push(cond);
    const isTrue = takesTrueBranch(cond.content);

    for (const stepDict of isTrue ? step.if_true : step.if_false) {
      if (this.cancelled) return;
      const parsed = parseStep(stepDict);
      if (parsed.type === "approval") {
        if (!(await this.runApprovalStep(parsed, this.currentStepIndex))) {
          // parity: quirk (b), returns from the branch only; the run goes on and ends "completed".
          this.status = "rejected";
          return;
        }
      } else {
        await this.runStep(parsed, wf);
      }
    }
  }

  /** Read and clear the pending decision (a method, so TS does not narrow it to null). */
  private takePendingDecision(): ApprovalDecision | null {
    const d = this.pendingDecision;
    this.pendingDecision = null;
    return d;
  }

  private dropPending(requestId: string): void {
    this.pendingApprovals = this.pendingApprovals.filter((a) => a.request_id !== requestId);
  }
}
