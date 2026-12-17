// `shyftlabs-continuum-ts`: port of the `continuum` package root (`continuum/__init__.py`). Re-exports
// every name of the Python root `__all__` (functions in camelCase, classes unchanged), plus the
// evaluation names Python imports at the root without listing them in `__all__`.
//
// TS difference: ESM cannot re-export conditionally, so Python's `try/except ImportError` blocks become
// static re-exports. The MCP tools are always available. The pure Temporal names come from
// `@shyftlabs/continuum-temporal/types` (no `@temporalio/*`); the Temporal runtime names (`TemporalClient`,
// `WorkerManager`, `HumanInLoopManager`, `AgentWorkflow`, `runAgentActivity`, `getTemporalClient`,
// `getWorkerManager`) are exported only from `shyftlabs-continuum-ts/temporal`.
//
// Importing this module sets everything up as `import continuum` does in Python: the runtime
// container (via the `@shyftlabs/continuum-runtime` re-exports below), the LLM providers (OpenAI
// default, `gemini/`, `google/`, Smart Gateway, Anthropic), the "redis" session provider and the
// "mem0" memory provider.
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";
import "@shyftlabs/continuum-session-redis";
import "@shyftlabs/continuum-memory-mem0";
import { VERSION } from "./version.js";

export { VERSION };
/** The package version (Python `continuum.__version__`), injected from package.json at build time. */
export const __version__: string = VERSION;

// Agent orchestration
export {
  AgentConfig,
  AgentError,
  AgentEvent,
  AgentExecutionError,
  AgentMemoryConfig,
  AgentResponse,
  AgentRunner,
  agentAsTool,
  BaseAgent,
  createAgent,
  createLoopAgent,
  createParallelAgent,
  createPlannerAgent,
  createReflectionAgent,
  createRouterAgent,
  createSequentialAgent,
  EventType,
  FailStrategy,
  generateCritiquePrompt,
  getGlobalStateManager,
  Handoff,
  HandoffData,
  HandoffError,
  HandoffManager,
  HandoffResult,
  LoopAgent,
  MaxTurnsExceededError,
  MemoryScope as AgentMemoryScope,
  MergeStrategy,
  ParallelAgent,
  PlannerAgent,
  PlanningConfig,
  ReflectionAgent,
  ReflectionConfig,
  ResponseStatus,
  Route,
  RouterAgent,
  RunContext,
  RunnerConfig,
  RunState,
  RunStateManager,
  RunStatus,
  SequentialAgent,
  TerminationConfig,
  TerminationType,
} from "@shyftlabs/continuum-agent";
// Config (`settings`), logging and exceptions
export {
  ConfigurationError,
  ErrorCategory,
  ErrorSeverity,
  getLogger,
  LangfuseError,
  LogContext,
  LogLevel,
  loggerForModule,
  NetworkError,
  ObservabilityError,
  OrchestratorError,
  ProviderError,
  settings,
  setupLogging,
  TracingError,
  ValidationError,
  wrapException,
} from "@shyftlabs/continuum-core";
// Evaluation (imported at the Python root but not listed in `__all__`)
export {
  CriterionScore,
  createEvaluatorAgent,
  EvalCase,
  EvalResult,
  EvalStatus,
  EvaluatorAgent,
  LangfuseDatasetClient,
} from "@shyftlabs/continuum-evaluation";
// LLM and context management
export {
  CompressionResult,
  CompressionStrategy,
  ContextManagementConfig,
  getProgressiveContextManager,
  LLMClient,
  LLMConfig,
  ProgressiveContextManager,
} from "@shyftlabs/continuum-llm";
// Memory
export {
  BaseMemoryProvider,
  createProvider,
  getGlobalMemoryClient,
  getProviderClass,
  getScopeDefinition,
  IntelligenceConfig,
  IntelligentMemoryClient,
  initializeGlobalMemory,
  isScopeRegistered,
  listProviders,
  listScopes,
  MemoryAddResult,
  MemoryClient,
  MemoryConfig,
  MemoryEntry,
  MemoryFilter,
  MemoryIsolationLevel,
  MemoryMetadata,
  MemoryScope,
  MemorySearchResult,
  registerProvider,
  registerScope,
  type ScopeDefinition,
} from "@shyftlabs/continuum-memory";

// Observability and error reporting
export {
  ErrorReporter,
  ErrorReportingContext,
  GenerationSpan,
  MetricsCollector,
  ObservabilityConfig,
  observe,
  reportError,
  reportException,
  Span,
  SpanLevel,
  Trace,
  TracingManager,
  traceAgent,
  traceTool,
} from "@shyftlabs/continuum-observability";
// Core: lifecycle, health, configuration validation, dependency injection
export {
  Container,
  ContainerConfig,
  checkAllHealth,
  getContainer,
  getHealthChecker,
  getLifecycleManager,
  HealthCheck,
  HealthCheckResult,
  HealthStatus,
  initializeOrchestrator,
  OrchestratorLifecycle,
  resetContainer,
  shutdownOrchestrator,
  validateConfiguration,
} from "@shyftlabs/continuum-runtime";
// Session
export {
  getGlobalSessionClient,
  initializeGlobalSessionClient,
  SessionClient,
  SessionConfig,
} from "@shyftlabs/continuum-session";
// Temporal: the pure names only (runtime names: `shyftlabs-continuum-ts/temporal`)
export {
  AgentRegistry,
  AgentStep,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStep,
  getAgentRegistry,
  ParallelStep,
  TemporalConfig,
  WorkflowInput,
  WorkflowResult,
} from "@shyftlabs/continuum-temporal/types";
// Local function tools: TS-only additions to the Python root, so a pnpm app (which cannot import the
// transitive @shyftlabs/continuum-tools) can define its own tools from this one package.
// Tools (MCP)
export {
  createStaticToolFilter,
  FunctionTool,
  type FunctionToolOptions,
  functionTool,
  MCPServer,
  MCPServerFunction,
  MCPServerSse,
  type MCPServerSseParams,
  MCPServerStdio,
  type MCPServerStdioParams,
  MCPServerStreamableHttp,
  type MCPServerStreamableHttpParams,
  MCPUtil,
  ToolExecutor,
  type ToolFilter,
  type ToolFilterCallable,
  type ToolFilterContext,
  type ToolFilterStatic,
} from "@shyftlabs/continuum-tools";
