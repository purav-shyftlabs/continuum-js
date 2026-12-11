// Port of continuum/temporal/human_in_loop.py: approve / reject / escalate / query a workflow's
// human-in-the-loop approvals through its submit_approval signal and query handlers.
import { getLogger, pyIsoNow, pyRepr } from "@shyftlabs/continuum-core";
import type { TemporalClient } from "./client.js";
import { type ApprovalDecision, ApprovalRequest } from "./types/index.js";
import {
  getPendingApprovalsQuery,
  getStatusQuery,
  submitApprovalSignal,
} from "./workflows/defs.js";

const logger = getLogger("continuum.temporal.human_in_loop");

/** Configuration for approval notifications (only `escalationHandler` is read, as in Python). */
export class ApprovalNotificationConfig {
  handler: ((request: ApprovalRequest) => Promise<void>) | null;
  webhookUrl: string | null;
  timeoutSeconds: number;
  escalationTimeout: number;
  escalationHandler: ((request: ApprovalRequest) => Promise<void>) | null;
  autoApproveConditions: ((request: ApprovalRequest) => boolean)[];

  constructor(init: Partial<ApprovalNotificationConfig> = {}) {
    this.handler = init.handler ?? null;
    this.webhookUrl = init.webhookUrl ?? null;
    this.timeoutSeconds = init.timeoutSeconds ?? 86400;
    this.escalationTimeout = init.escalationTimeout ?? 7200;
    this.escalationHandler = init.escalationHandler ?? null;
    this.autoApproveConditions = init.autoApproveConditions ?? [];
  }
}

/**
 * High-level API for human-in-the-loop approvals. Works with any workflow that has a
 * submit_approval signal handler and get_pending_approvals query handler.
 */
export class HumanInLoopManager {
  private readonly _client: TemporalClient;
  private readonly _notificationConfig: ApprovalNotificationConfig;

  constructor(client: TemporalClient, notificationConfig?: ApprovalNotificationConfig | null) {
    this._client = client;
    this._notificationConfig = notificationConfig ?? new ApprovalNotificationConfig();
  }

  private decision(
    request_id: string,
    decision: string,
    decided_by: string,
    reason: string | null,
  ): ApprovalDecision {
    return { request_id, decision, decided_by, reason, decided_at: pyIsoNow() };
  }

  /** Approve a pending request. */
  async approve(
    workflowId: string,
    requestId: string,
    decidedBy: string,
    reason = "",
  ): Promise<void> {
    await this.submitDecision(
      workflowId,
      this.decision(requestId, "approved", decidedBy, reason || null),
    );
  }

  /** Reject a pending request. */
  async reject(
    workflowId: string,
    requestId: string,
    decidedBy: string,
    reason = "",
  ): Promise<void> {
    await this.submitDecision(
      workflowId,
      this.decision(requestId, "rejected", decidedBy, reason || null),
    );
  }

  /** Submit any approval decision. */
  async submitDecision(workflowId: string, decision: ApprovalDecision): Promise<void> {
    const handle = await this._client.getWorkflowHandle(workflowId);
    await handle.signal(submitApprovalSignal, decision);
  }

  /** Get pending approvals for a workflow. */
  async getPendingApprovals(workflowId: string): Promise<Record<string, unknown>[]> {
    const handle = await this._client.getWorkflowHandle(workflowId);
    return handle.query(getPendingApprovalsQuery);
  }

  /** Get current workflow status. */
  async getWorkflowStatus(workflowId: string): Promise<Record<string, unknown>> {
    const handle = await this._client.getWorkflowHandle(workflowId);
    return handle.query(getStatusQuery);
  }

  /** Escalate a pending approval. */
  async escalate(workflowId: string, requestId: string, escalateTo: string): Promise<void> {
    const decision = this.decision(
      requestId,
      "escalated",
      escalateTo,
      `Escalated to ${escalateTo}`,
    );
    const escalationHandler = this._notificationConfig.escalationHandler;
    if (escalationHandler) {
      const pending = await this.getPendingApprovals(workflowId);
      const match = pending.find((r) => r.request_id === requestId);
      if (match) {
        // Throws for a tool-approval entry (no step_index), as Python's model_validate does.
        await escalationHandler(ApprovalRequest.parse(match));
      } else {
        logger.warning(
          "Escalation: request_id '%s' not found in pending approvals for workflow '%s'. Available request_ids: %s",
          requestId,
          workflowId,
          pyRepr(pending.map((r) => r.request_id ?? null)),
        );
      }
    }
    await this.submitDecision(workflowId, decision);
  }
}
