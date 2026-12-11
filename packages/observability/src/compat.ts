// `@shyftlabs/continuum-observability/compat`: snake_case aliases of the camelCase API (spec 06 §1.2), so
// mechanically ported call sites in other groups work. Classes keep their Python names and are
// imported from the main entry.

import { traceTool } from "./decorators.js";
import { traceAgent } from "./decorators-agent.js";
import {
  disableErrorReporting,
  enableErrorReporting,
  flushErrors,
  getErrorReporter,
  type ReportErrorOptions,
  reportError,
  reportException,
} from "./error-reporter.js";
import { initializeObservability, isInitialized, resetInitialization } from "./initialization.js";
import {
  exportMetrics,
  getMetricsCollector,
  getMetricsSummary,
  initializeMetricsCollector,
  resetMetrics,
} from "./metrics/index.js";
import { getProviderManager } from "./provider-manager.js";
import { getProvider, getProviderRegistry, registerProvider } from "./providers/index.js";
import {
  buildLangfuseMetadata,
  clearTraceContext,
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
  restoreTraceContext,
  setSamplingEnabled,
  setTraceContext,
  tracedOperation,
  truncateData,
} from "./trace-context.js";

/** `report_exception(context, ...)` keeps the Python argument order; the error is an option. */
export function report_exception(
  context: string,
  options: Omit<ReportErrorOptions, "context" | "session_id" | "immediate"> & { error: unknown },
): void {
  const { error, ...rest } = options;
  reportException(context, error, rest);
}

export {
  buildLangfuseMetadata as build_langfuse_metadata,
  clearTraceContext as clear_trace_context,
  disableErrorReporting as disable_error_reporting,
  enableErrorReporting as enable_error_reporting,
  exportMetrics as export_metrics,
  flushErrors as flush_errors,
  getCurrentAgentName as get_current_agent_name,
  getCurrentRunId as get_current_run_id,
  getCurrentSessionId as get_current_session_id,
  getCurrentSpanClient as get_current_span_client,
  getCurrentSpanId as get_current_span_id,
  getCurrentTraceClient as get_current_trace_client,
  getCurrentTraceId as get_current_trace_id,
  getCurrentUserId as get_current_user_id,
  getErrorReporter as get_error_reporter,
  getMetricsCollector as get_metrics_collector,
  getMetricsSummary as get_metrics_summary,
  getParentClient as get_parent_client,
  getParentObservationId as get_parent_observation_id,
  getProvider as get_provider,
  getProviderManager as get_provider_manager,
  getProviderRegistry as get_provider_registry,
  getTraceMetadata as get_trace_metadata,
  initializeMetricsCollector as initialize_metrics_collector,
  initializeObservability as initialize_observability,
  isInitialized as is_initialized,
  isSamplingEnabled as is_sampling_enabled,
  registerProvider as register_provider,
  reportError as report_error,
  resetInitialization as reset_initialization,
  resetMetrics as reset_metrics,
  restoreTraceContext as restore_trace_context,
  setSamplingEnabled as set_sampling_enabled,
  setTraceContext as set_trace_context,
  traceAgent as trace_agent,
  tracedOperation as traced_operation,
  traceTool as trace_tool,
  truncateData as truncate_data,
};
