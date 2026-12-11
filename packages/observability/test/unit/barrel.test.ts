// TS-only: the barrel exports exactly the names of continuum.observability.__all__ (camelCase for
// functions, Python names for classes) plus the documented subpath extras (spec 06 §1.2). The spec
// says 52, but the v2.1.0 __all__ (and the spec's own list) has 55 entries.
import { describe, expect, it } from "vitest";
import * as compat from "../../src/compat.js";
import * as barrel from "../../src/index.js";

const PY_ALL = [
  "ObservabilityConfig",
  "TracingManager",
  "Trace",
  "Span",
  "GenerationSpan",
  "SpanLevel",
  "TraceScope",
  "SpanScope",
  "TraceContextToken",
  "get_current_trace_id",
  "get_current_trace_client",
  "get_current_span_id",
  "get_current_span_client",
  "get_current_user_id",
  "get_current_session_id",
  "get_current_agent_name",
  "get_current_run_id",
  "get_parent_observation_id",
  "get_parent_client",
  "set_trace_context",
  "restore_trace_context",
  "clear_trace_context",
  "get_trace_metadata",
  "build_langfuse_metadata",
  "truncate_data",
  "traced_operation",
  "observe",
  "trace_tool",
  "trace_agent",
  "ObservationContext",
  "ErrorReporter",
  "ErrorReportingContext",
  "get_error_reporter",
  "report_error",
  "report_exception",
  "enable_error_reporting",
  "disable_error_reporting",
  "flush_errors",
  "MetricsCollector",
  "get_metrics_collector",
  "get_metrics_summary",
  "initialize_metrics_collector",
  "reset_metrics",
  "ObservabilityProvider",
  "ProviderCapabilities",
  "ProviderManager",
  "ProviderRegistry",
  "LangfuseProvider",
  "get_provider_manager",
  "get_provider",
  "get_provider_registry",
  "register_provider",
  "initialize_observability",
  "is_initialized",
  "reset_initialization",
];

// TraceContextToken is a type-only export in TS (an interface), so it has no runtime key.
const TYPE_ONLY = new Set(["TraceContextToken"]);

/** Exported beyond `__all__`: the §1.2 subpath extras and the documented TS additions. */
const EXTRAS = [
  // trace_context / tracing / metrics / data_redaction / providers subpath extras (§1.2)
  "MAX_TRACE_DATA_SIZE",
  "isSamplingEnabled",
  "setSamplingEnabled",
  "SpanKind",
  "TraceData",
  "SpanData",
  "GenerationData",
  "LatencyMetric",
  "TokenUsageMetric",
  "ErrorMetric",
  "MetricsExporter",
  "PrometheusExporter",
  "JSONFileExporter",
  "StatsD_Exporter",
  "StatsDExporter",
  "CompositeExporter",
  "exportMetrics",
  "redactForTelemetry",
  "LangfuseClient",
  // TS additions: async-context fork (§4.1), Langfuse loading/auth (§4.2), agent factory (§5.2),
  // observe toggle (§4.4), VERSION
  "forkTraceContext",
  "ensureLangfuseLoaded",
  "isLangfuseLoading",
  "langfuseAuthCheck",
  "toLangfuseUsage",
  "tracingManagerFactory",
  "setObserveEnabled",
  // TS additions: settle the async `langfuse` import before the first trace (start-up race)
  "observabilityReady",
  "isObservabilityDeferred",
  "VERSION",
];

const camel = (name: string): string =>
  name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

const aliases: Record<string, unknown> = { ...compat };
const api: Record<string, unknown> = { ...barrel };

describe("observability barrel", () => {
  it("exports exactly the __all__ names plus the subpath extras", () => {
    const expected = PY_ALL.filter((n) => !TYPE_ONLY.has(n)).map(camel);
    expect(expected).toHaveLength(54);
    expect(Object.keys(barrel).sort()).toEqual([...expected, ...EXTRAS].sort());
  });

  it("compat exports the snake_case alias of every __all__ function", () => {
    const snake = PY_ALL.filter((n) => /^[a-z]/.test(n) && n !== "observe");
    for (const name of snake) {
      expect(compat, name).toHaveProperty(name);
      if (name !== "report_exception") {
        expect(aliases[name]).toBe(api[camel(name)]);
      }
    }
  });
});
