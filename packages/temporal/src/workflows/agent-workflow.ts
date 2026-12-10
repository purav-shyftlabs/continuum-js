// Port of continuum/temporal/workflows/agent_workflow.py: the `AgentWorkflow` workflow type. The
// logic lives in AgentWorkflowState; this binds its signal and query handlers to Temporal.
import { setHandler } from "@temporalio/workflow";
import { WorkflowInput, type WorkflowResult } from "../types/models.js";
import { AgentWorkflowState } from "./agent-workflow-state.js";
import {
  cancelWorkflowSignal,
  getApprovalDecisionQuery,
  getPendingApprovalsQuery,
  getStatusQuery,
  injectInputSignal,
  requestToolApprovalSignal,
  submitApprovalSignal,
} from "./defs.js";
import { temporalRuntime } from "./runtime.js";

/**
 * Generic workflow that interprets a declarative step list (agent, approval, parallel, conditional,
 * wait). Agents are looked up by name in the registry when the activity runs.
 */
export async function AgentWorkflow(input: WorkflowInput): Promise<WorkflowResult> {
  const s = new AgentWorkflowState(temporalRuntime());
  setHandler(submitApprovalSignal, (d) => s.submitApproval(d));
  setHandler(requestToolApprovalSignal, (info) => s.requestToolApproval(info));
  setHandler(cancelWorkflowSignal, () => s.cancelWorkflow());
  setHandler(injectInputSignal, (data) => s.injectInput(data));
  setHandler(getStatusQuery, () => s.getStatus());
  setHandler(getApprovalDecisionQuery, (requestId) => s.getApprovalDecision(requestId));
  setHandler(getPendingApprovalsQuery, () => s.getPendingApprovals());
  return s.run(WorkflowInput.parse(input));
}
