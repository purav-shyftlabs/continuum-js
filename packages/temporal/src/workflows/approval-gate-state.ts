// The approval gate that sequential_workflow.py and loop_workflow.py each define (`_wait_for_approval`
// and the submit/cancel/pending handlers), written once. Bundle-safe: no Node APIs.
import { type AgentActivityResult, ApprovalDecision, NotificationParams } from "../types/models.js";
import { errText, hex12, NO_RUNTIME, type WorkflowRuntime } from "./runtime.js";

/** Shared state of the Sequential and Loop workflows. */
export class ApprovalGateState {
  status = "running";
  stepResults: AgentActivityResult[] = [];
  approvalDecisions: ApprovalDecision[] = [];
  pendingApprovals: Record<string, unknown>[] = [];
  cancelled = false;
  pendingDecision: ApprovalDecision | null = null;
  protected readonly rt: WorkflowRuntime;

  constructor(runtime: Partial<WorkflowRuntime> = {}) {
    this.rt = { ...NO_RUNTIME, ...runtime };
  }

  /**
   * parity: quirk (e), no request-id or allow-list check; the last decision wins. A payload that is
   * not an ApprovalDecision is dropped (Python's converter would fail the activation instead).
   */
  submitApproval(payload?: unknown): void {
    const parsed = ApprovalDecision.safeParse(payload);
    if (parsed.success) this.pendingDecision = parsed.data;
  }

  cancelWorkflow(): void {
    this.cancelled = true;
  }

  getPendingApprovals(): Record<string, unknown>[] {
    return [...this.pendingApprovals];
  }

  /** Waits for a decision; true only for `approved`. `prefix` is `seq-approval` or `loop-approval`. */
  protected async waitForApproval(
    prefix: string,
    stepIndex: number,
    description: string,
    context: string,
    timeout: number,
  ): Promise<boolean> {
    const requestId = `${prefix}-${hex12(this.rt)}`;
    // No `approvers` key here, unlike AgentWorkflow.
    const info = {
      request_id: requestId,
      workflow_id: this.rt.workflowId(),
      step_index: stepIndex,
      description,
      context,
      timeout,
    };
    this.pendingApprovals.push(info);
    this.status = "waiting_for_approval";
    this.pendingDecision = null;

    // Here the notification goes out after the status change (AgentWorkflow: before).
    try {
      await this.rt.executeActivity(
        "send_notification_activity",
        NotificationParams.parse({ type: "approval_required", payload: info }),
        { startToCloseTimeout: 30_000 },
      );
    } catch (e) {
      if (this.rt.isCancellation(e)) throw e;
      this.rt.logger.warning(
        "Notification activity failed for approval %s: %s. Workflow continues without notification.",
        requestId,
        errText(e),
      );
    }

    const woke = await this.rt.condition(
      () => this.pendingDecision !== null || this.cancelled,
      timeout * 1000,
    );
    if (!woke) {
      this.dropPending(requestId);
      return false;
    }
    if (this.cancelled) return false;

    const decision = this.takePendingDecision();
    this.dropPending(requestId);
    if (decision) {
      this.approvalDecisions.push(decision);
      this.status = "running";
      return decision.decision === "approved";
    }
    return false;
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
