// Signal and query definitions shared by the workflows, the client and HumanInLoopManager. The names
// are byte-identical to the Python handler names, so Python and TS clients can signal either worker.
import {
  defineQuery,
  defineSignal,
  type QueryDefinition,
  type SignalDefinition,
} from "@temporalio/workflow";

/** `submit_approval(decision)`: a reviewer's ApprovalDecision (any payload is accepted, then validated). */
export const submitApprovalSignal: SignalDefinition<[unknown?]> =
  defineSignal<[unknown?]>("submit_approval");
/** `request_tool_approval(info)`: an activity registers an ad-hoc tool approval. */
export const requestToolApprovalSignal: SignalDefinition<[unknown]> =
  defineSignal<[unknown]>("request_tool_approval");
/** `cancel_workflow()`. */
export const cancelWorkflowSignal: SignalDefinition<[]> = defineSignal("cancel_workflow");
/** `inject_input(data)`: stored, never read (Python parity). */
export const injectInputSignal: SignalDefinition<[unknown]> =
  defineSignal<[unknown]>("inject_input");

/** `get_status()`. */
export const getStatusQuery: QueryDefinition<Record<string, unknown>> =
  defineQuery<Record<string, unknown>>("get_status");
/** `get_approval_decision(request_id)`. */
export const getApprovalDecisionQuery: QueryDefinition<
  Record<string, unknown>,
  [string]
> = defineQuery<Record<string, unknown>, [string]>("get_approval_decision");
/** `get_pending_approvals()`. */
export const getPendingApprovalsQuery: QueryDefinition<Record<string, unknown>[]> =
  defineQuery<Record<string, unknown>[]>("get_pending_approvals");
