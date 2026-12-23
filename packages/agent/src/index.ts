// Public barrel of @shyftlabs/continuum-agent (continuum/agent/__init__.py `__all__`). Also exported (Python
// imports them from their modules): HANDOFF_TOOL_PREFIX, PrepareRunResult, the circuit breaker,
// publishActivePolicy and the tool-call accessors.
// Types that public signatures reference are exported too, so typedoc's notExported check passes.
export * from "./approval.js";
export type {
  PendingToolCall,
  ResumeDecisions,
  ToolCallDecision,
} from "./approval-interrupt.js";
export * from "./base.js";
export type * from "./base-types.js";
export * from "./config.js";
export * from "./config-workflow.js";
export * from "./exceptions.js";
export type { LoopState } from "./execution/executor-passes.js";
export type { TurnSpan } from "./execution/executor-turn.js";
export type { HandoffLoopExecutor } from "./execution/handoff-executor.js";
export * from "./execution/index.js";
export type { RunFinalizer } from "./execution/run-finalizer.js";
export type { RunLifecycle } from "./execution/run-lifecycle.js";
export type {
  HistoryMessage,
  HistorySummarizerInit,
  SummarizerLLMClient,
} from "./handoff/history.js";
export {
  defaultHistoryMapper,
  HandoffManager,
  HistorySummarizer,
  summarizeConversation,
} from "./handoff/index.js";
export type { HandoffAgent, HandoffManagerInit, PrepareHandoffOptions } from "./handoff/manager.js";
export * from "./interfaces/index.js";
export {
  getGlobalStateManager,
  initializeGlobalStateManager,
  RunStateManager,
} from "./persistence/index.js";
export type { RunStateManagerOptions, RunStateRedis } from "./persistence/state.js";
export * from "./runner/index.js";
export type { PreflightSessionClient, RunnerToolExecutorHooks } from "./runner/prepare.js";
export * from "./runner/sse.js";
export * from "./services/index.js";
export type { SmartLayerLlmClient } from "./smart-layer/classifier.js";
// The root package re-exports MemoryScope under this alias (continuum/__init__.py).
export { MemoryScope as AgentMemoryScope } from "./types/enums.js";
export * from "./types.js";
export * from "./utils/circuit-breaker.js";
export * from "./utils/context-utils.js";
export * from "./utils/message-utils.js";
export { tcArgs, tcId, tcName, tcToDict } from "./utils/tool-call.js";
export * from "./utils/validation-utils.js";
export { VERSION } from "./version.js";
export type { CreateDebateAgentOptions, DebateAgent } from "./workflow/debate.js";
export type { DebateConfig } from "./workflow/debate-config.js";
export {
  createDebateAgent,
  createLoopAgent,
  createParallelAgent,
  createPlannerAgent,
  createReflectionAgent,
  createRouterAgent,
  createScatterAgent,
  createSequentialAgent,
  createSupervisedAgent,
  generateCritiquePrompt,
  LoopAgent,
  ParallelAgent,
  PlannerAgent,
  ReflectionAgent,
  RouterAgent,
  SequentialAgent,
} from "./workflow/index.js";
export type {
  CreateLoopAgentOptions,
  LoopAgentInit,
  LoopDriveOptions,
  LoopIteration,
} from "./workflow/loop.js";
export type { CreateParallelAgentOptions, ParallelAgentInit } from "./workflow/parallel.js";
export type { PlannerAgentInit, PlannerDriveOptions, PlannerSpan } from "./workflow/planner.js";
export type { CreatePlannerAgentOptions } from "./workflow/planner-factory.js";
export type { PlannerMode, PlanStep } from "./workflow/planner-prompts.js";
export type { VerdictMode } from "./workflow/quality-gate.js";
export type {
  CreateReflectionAgentOptions,
  Critique,
  GenerateCritiquePromptOptions,
  ReflectionAgentInit,
  ReflectionDriveOptions,
} from "./workflow/reflection.js";
export type {
  CreateRouterAgentOptions,
  CustomRouter,
  RouteOptions,
  RouterAgentInit,
} from "./workflow/router.js";
export type { CreateScatterAgentOptions, ScatterAgent } from "./workflow/scatter.js";
export type { ScatterConfig } from "./workflow/scatter-config.js";
export type { CreateSequentialAgentOptions, SequentialAgentInit } from "./workflow/sequential.js";
export type {
  CreateSupervisedAgentOptions,
  SupervisedDriveOptions,
  SupervisedSequentialAgent,
  SupervisorScore,
} from "./workflow/supervised.js";
export type { SupervisedConfig } from "./workflow/supervised-config.js";
export type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./workflow/types.js";
