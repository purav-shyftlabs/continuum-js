// The result and option shapes of MetricsCollector (spec 06 §3.7), split out of collector.ts.
// Stats dicts keep the Python snake_case keys; option keys keep the keyword names.

/** `get_latency_stats()` result: only `count` when no latency has a duration. */
export interface LatencyStats {
  count: number;
  mean_ms?: number;
  min_ms?: number;
  max_ms?: number;
  p50_ms?: number;
  p95_ms?: number;
  p99_ms?: number;
}

/** Per-model entry of {@link TokenStats.by_model}. */
export interface ModelUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: number;
  call_count: number;
}

/** `get_token_stats()` result; the cost and model keys are absent when nothing was tracked. */
export interface TokenStats {
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd?: number;
  by_model?: Record<string, ModelUsage>;
  model_count?: number;
}

/** `get_error_stats()` result. */
export interface ErrorStats {
  total_errors: number;
  by_type?: Record<string, number>;
  by_operation?: Record<string, number>;
}

/** Summary of one custom metric. */
export interface CustomMetricSummary {
  count: number;
  sum: number;
  mean: number;
}

/** `get_summary()` result, the input of every exporter. */
export interface MetricsSummary {
  latency: LatencyStats;
  tokens: TokenStats;
  errors: ErrorStats;
  custom: Record<string, CustomMetricSummary>;
}

/** Keyword options of {@link MetricsCollector.trackTokens}. */
export interface TrackTokensOptions {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Calculated as prompt + completion if not provided. */
  total_tokens?: number | null;
  model?: string | null;
}

/** Keyword options of {@link MetricsCollector.reportToTrace} (all default true). */
export interface ReportToTraceOptions {
  include_latency?: boolean;
  include_tokens?: boolean;
  include_errors?: boolean;
  include_custom?: boolean;
}

/** The trace surface metrics are reported to (a `Trace` satisfies it). */
export interface MetricsTrace {
  update(options: { metadata?: Record<string, unknown>; tags?: string[] }): unknown;
  score(name: string, value: number, options?: { comment?: string | null }): unknown;
  event(
    name: string,
    options?: { input?: unknown; output?: unknown; metadata?: Record<string, unknown> },
  ): unknown;
}
