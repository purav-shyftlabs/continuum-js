// `@shyftlabs/continuum-temporal`: everything in `./types` plus the runtime (workflows,
// activities, client, worker, HITL, approval adapter), which needs the @temporalio/* peers.

// 07-WP6: the runtime (Node only for the worker).
export {
  HEARTBEAT_INTERVAL,
  run_agent_activity,
  runAgentActivity,
  send_notification_activity,
  sendNotificationActivity,
} from "./activities.js";
export {
  type ApprovalWorkflowClient,
  type ApprovalWorkflowHandle,
  internals as approvalAdapterInternals,
  type TemporalApprovalHandlerOptions,
  type TemporalToolApprovalOptions,
  temporalApprovalHandler,
  temporalToolApproval,
} from "./approval-adapter.js";
export {
  getTemporalClient,
  resetTemporalClient,
  type StartWorkflowOptions,
  TemporalClient,
} from "./client.js";
export { ApprovalNotificationConfig, HumanInLoopManager } from "./human-in-loop.js";
export * from "./types/index.js";
export { VERSION } from "./version.js";
export { getWorkerManager, resetWorkerManager, WorkerManager } from "./worker.js";
// 07-WP5: workflows (Node only; the worker bundles ./workflows/index.ts).
export {
  AgentWorkflowState,
  mergeParallelResults,
  TRUTHY_CONDITIONS,
  takesTrueBranch,
} from "./workflows/agent-workflow-state.js";
export { ApprovalGateState } from "./workflows/approval-gate-state.js";
export * from "./workflows/defs.js";
export * from "./workflows/index.js";
export { LoopWorkflowInput, LoopWorkflowState } from "./workflows/loop-workflow.js";
export {
  mergeAgentOutputs,
  ParallelWorkflowInput,
  ParallelWorkflowState,
} from "./workflows/parallel-workflow.js";
export type { WorkflowLogger, WorkflowRuntime } from "./workflows/runtime.js";
export {
  SequentialWorkflowInput,
  SequentialWorkflowState,
} from "./workflows/sequential-workflow.js";
