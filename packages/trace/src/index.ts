// Decision trace: an ordered record of how an agent reached its answer (continuum.agent.trace).
// The recorder, stores and config are also available from the /recorder, /store and /config subpaths.
export {
  checkpointEnabled,
  getTraceStore,
  isTraceEnabled,
  traceDetail,
} from "./config.js";
export { diffTraces, type StepDiff, type StepView, type TraceDiff } from "./diff.js";
export { applyOverride } from "./fork.js";
export {
  type GuardrailOptions,
  type HandoffOptions,
  type LlmCallOptions,
  type RecordOptions,
  type StepPosition,
  type ToolCallOptions,
  TraceRecorder,
  type WorkflowStepOptions,
} from "./recorder.js";
export {
  InMemoryTraceStore,
  isTraceStore,
  NullTraceStore,
  type RedisLike,
  RedisTraceStore,
  type RedisTraceStoreOptions,
  type TraceStore,
} from "./store.js";
export {
  DecisionStep,
  type DecisionStepInit,
  DecisionTrace,
  type DecisionTraceInit,
  parseStepKind,
  parseTraceDetail,
  redactionMarker,
  SCHEMA_VERSION,
  StepKind,
  TraceDetail,
  type TraceMetrics,
} from "./types.js";
export { VERSION } from "./version.js";
