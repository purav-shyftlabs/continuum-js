// @shyftlabs/continuum-observability (port of continuum.observability): the 55 `__all__` names in camelCase
// plus the subpath extras of spec 06 §1.2. Snake_case aliases are in compat.ts.
// Types that public signatures reference are exported too, so typedoc's notExported check passes.
export {
  type LangfuseKwargs,
  ObservabilityConfig,
  type ObservabilityConfigInput,
} from "./config.js";
export { type RedactForTelemetryOptions, redactForTelemetry } from "./data-redaction.js";
export {
  type AnyFunction,
  type FunctionDecorator,
  type InputCaptureOptions,
  type ObserveOptions,
  observe,
  setObserveEnabled,
  type TraceToolOptions,
  traceTool,
} from "./decorators.js";
export { type TraceAgentOptions, traceAgent } from "./decorators-agent.js";
export { ObservationContext, type ObservationContextOptions } from "./decorators-context.js";
export {
  disableErrorReporting,
  ErrorReporter,
  ErrorReportingContext,
  type ErrorReportingContextOptions,
  enableErrorReporting,
  flushErrors,
  getErrorReporter,
  type ReportErrorOptions,
  reportError,
  reportException,
} from "./error-reporter.js";
export {
  initializeObservability,
  isInitialized,
  isObservabilityDeferred,
  observabilityReady,
  resetInitialization,
} from "./initialization.js";
export type {
  CustomMetricSummary,
  ErrorStats,
  LatencyStats,
  MetricsSummary,
  MetricsTrace,
  ModelUsage,
  ReportToTraceOptions,
  TokenStats,
  TrackTokensOptions,
} from "./metrics/collector.js";
export type {
  ExportableMetrics,
  ExportMetricsOptions,
  JSONFileExporterOptions,
  PrometheusExporterOptions,
  StatsDExporterOptions,
} from "./metrics/exporters.js";
export {
  CompositeExporter,
  ErrorMetric,
  exportMetrics,
  getMetricsCollector,
  getMetricsSummary,
  initializeMetricsCollector,
  JSONFileExporter,
  LatencyMetric,
  MetricsCollector,
  MetricsExporter,
  PrometheusExporter,
  resetMetrics,
  StatsD_Exporter,
  StatsDExporter,
  TokenUsageMetric,
} from "./metrics/index.js";
export { getProviderManager, ProviderManager } from "./provider-manager.js";
export * from "./providers/index.js";
export {
  buildLangfuseMetadata,
  clearTraceContext,
  forkTraceContext,
  getCurrentAgentName,
  getCurrentRunId,
  getCurrentSessionId,
  getCurrentSpanClient,
  getCurrentSpanId,
  getCurrentTraceClient,
  getCurrentTraceId,
  getCurrentUserId,
  getParentClient,
  getParentObservationId,
  getTraceMetadata,
  isSamplingEnabled,
  MAX_TRACE_DATA_SIZE,
  type ObservationClient,
  restoreTraceContext,
  SpanScope,
  type SpanScopeOptions,
  setSamplingEnabled,
  setTraceContext,
  type TraceContextToken,
  type TraceContextValues,
  type TracedOperationOptions,
  TraceScope,
  tracedOperation,
  truncateData,
} from "./trace-context.js";
export * from "./tracing.js";
export * from "./tracing-manager.js";
export { VERSION } from "./version.js";
