// Port of MetricsCollector and the global accessors in continuum/observability/metrics.py
// (spec 06 §3.7). Stats dicts keep the Python snake_case keys; option keys keep the keyword names.
import { getLogger, pyIsoNow, pyRound, pyStr } from "@shyftlabs/continuum-core";
import * as providerManager from "../provider-manager.js";
import { ErrorMetric, LatencyMetric, perfCounter, TokenUsageMetric } from "./types.js";

const logger = getLogger("continuum.observability.metrics");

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

// Python indexes these with [], so a stats dict without the key raises KeyError('<key>').
function need(stats: LatencyStats, key: "mean_ms" | "p95_ms" | "p99_ms"): number {
  const v = stats[key];
  if (v === undefined) throw Object.assign(new Error(`'${key}'`), { name: "KeyError" });
  return v;
}

/**
 * Most entries kept per list (latencies, token usage, errors, each custom metric); older ones are
 * dropped. Deviation from Python, whose lists grow without bound: the runner records into the
 * global collector on every run and nothing resets it, so a long-lived process leaked about
 * 330 bytes per run. Stats and reports cover the most recent entries.
 */
export const METRICS_HISTORY_LIMIT = 1000;

/** Append `item`, dropping the oldest entries past {@link METRICS_HISTORY_LIMIT}. */
function append<T>(list: T[], item: T): void {
  if (list.push(item) > METRICS_HISTORY_LIMIT) list.splice(0, list.length - METRICS_HISTORY_LIMIT);
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

/**
 * Python 3.12+ `sum()` of floats: Neumaier-compensated, so it can differ from a naive sum in the
 * last bit. (Same as system-one's private helper; shortcut: move to core compat when a third user
 * appears.)
 */
function floatSum(values: number[]): number {
  let f = 0;
  let c = 0;
  for (const x of values) {
    const t = f + x;
    c += Math.abs(f) >= Math.abs(x) ? f - t + x : x - t + f;
    f = t;
  }
  return c && Number.isFinite(c) ? f + c : f;
}

/**
 * Collects and reports metrics to Langfuse.
 *
 * Provides utilities for tracking latency, token usage, errors, and custom metrics. All metrics
 * are sent to Langfuse as scores on the associated trace.
 */
export class MetricsCollector {
  _latencies: LatencyMetric[] = [];
  _token_usage: TokenUsageMetric[] = [];
  _errors: ErrorMetric[] = [];
  _custom_metrics: Record<string, number[]> = {};

  /** Clear all collected metrics. */
  reset(): void {
    this._latencies.length = 0;
    this._token_usage.length = 0;
    this._errors.length = 0;
    this._custom_metrics = {};
  }

  /** Start a latency timer; call `stop()` on it, then {@link addLatency}. */
  startLatency(name: string, metadata?: Record<string, unknown> | null): LatencyMetric {
    return new LatencyMetric(name, perfCounter(), null, null, metadata || {});
  }

  /** Append a latency measurement (a stopped {@link startLatency} metric). */
  addLatency(metric: LatencyMetric): void {
    append(this._latencies, metric);
  }

  /**
   * Track the latency of `fn` (sync or async); the metric is stopped and recorded when it settles,
   * even if it throws. Returns what `fn` returns.
   */
  trackLatency<T>(
    name: string,
    fn: (metric: LatencyMetric) => T,
    metadata?: Record<string, unknown> | null,
  ): T {
    const metric = this.startLatency(name, metadata);
    const done = (): void => {
      metric.stop();
      append(this._latencies, metric);
    };
    let result: T;
    try {
      result = fn(metric);
    } catch (e) {
      done();
      throw e;
    }
    if (result instanceof Promise) return result.finally(done) as T;
    done();
    return result;
  }

  /** Async form of {@link trackLatency}: awaits `fn`, then records the metric. */
  async trackLatencyAsync<T>(
    name: string,
    fn: (metric: LatencyMetric) => T | Promise<T>,
    metadata?: Record<string, unknown> | null,
  ): Promise<T> {
    const metric = this.startLatency(name, metadata);
    try {
      return await fn(metric);
    } finally {
      metric.stop();
      append(this._latencies, metric);
    }
  }

  /** Record a latency measurement directly. */
  recordLatency(name: string, durationMs: number, metadata?: Record<string, unknown> | null): void {
    append(this._latencies, new LatencyMetric(name, 0, 0, durationMs, metadata || {}));
  }

  /** Track token usage for an LLM call. */
  trackTokens(name: string, options: TrackTokensOptions = {}): TokenUsageMetric {
    const prompt = options.prompt_tokens ?? 0;
    const completion = options.completion_tokens ?? 0;
    const metric = new TokenUsageMetric(name, {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: options.total_tokens ?? prompt + completion,
      model: options.model ?? null,
    });
    append(this._token_usage, metric);
    return metric;
  }

  /** Track an error occurrence; the type is the error's (Python) class name. */
  trackError(name: string, error: Error, metadata?: Record<string, unknown> | null): ErrorMetric {
    const type = error.name && error.name !== "Error" ? error.name : error.constructor.name;
    const metric = new ErrorMetric(name, type || "Error", pyStr(error), metadata || {});
    append(this._errors, metric);
    return metric;
  }

  /** Record a custom numeric metric. */
  recordMetric(name: string, value: number): void {
    const values = this._custom_metrics[name];
    if (values) append(values, value);
    else this._custom_metrics[name] = [value];
  }

  /** Increment a counter metric (default: 1). */
  increment(name: string, value = 1.0): void {
    this.recordMetric(name, value);
  }

  /** Latency statistics, filtered by operation name when one is given. */
  getLatencyStats(name?: string | null): LatencyStats {
    const latencies = name ? this._latencies.filter((l) => l.name === name) : this._latencies;
    if (latencies.length === 0) return { count: 0 };
    const durations = latencies.flatMap((l) => (l.duration_ms == null ? [] : [l.duration_ms]));
    if (durations.length === 0) return { count: latencies.length };
    const s = [...durations].sort((a, b) => a - b);
    const n = s.length;
    const last = s[n - 1] as number;
    return {
      count: n,
      mean_ms: floatSum(durations) / n,
      min_ms: s[0] as number,
      max_ms: last,
      p50_ms: s[Math.floor(n / 2)] as number,
      p95_ms: n > 1 ? (s[Math.trunc(n * 0.95)] as number) : last,
      p99_ms: n > 1 ? (s[Math.trunc(n * 0.99)] as number) : last,
    };
  }

  /** Token usage statistics: totals, costs, and per-model breakdown. */
  getTokenStats(): TokenStats {
    const usage = this._token_usage;
    if (usage.length === 0) {
      return { total_prompt_tokens: 0, total_completion_tokens: 0, total_tokens: 0 };
    }
    let totalCost = 0.0;
    for (const t of usage) totalCost += t.costEstimate || 0;
    const byModel: Record<string, ModelUsage> = {};
    for (const t of usage) {
      const model = t.model;
      if (!model) {
        logger.warning(
          "Token usage metric missing model name: %s. Model must be provided for proper tracking.",
          t.name,
        );
        continue;
      }
      byModel[model] ??= {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cost_usd: 0.0,
        call_count: 0,
      };
      const m = byModel[model];
      m.prompt_tokens += t.prompt_tokens;
      m.completion_tokens += t.completion_tokens;
      m.total_tokens += t.total_tokens;
      m.call_count += 1;
      const cost = t.costEstimate;
      if (cost) m.cost_usd += cost;
    }
    return {
      total_prompt_tokens: sum(usage.map((t) => t.prompt_tokens)),
      total_completion_tokens: sum(usage.map((t) => t.completion_tokens)),
      total_tokens: sum(usage.map((t) => t.total_tokens)),
      estimated_cost_usd: pyRound(totalCost, 6),
      by_model: byModel,
      model_count: Object.keys(byModel).length,
    };
  }

  /** Error counts by type and by operation. */
  getErrorStats(): ErrorStats {
    if (this._errors.length === 0) return { total_errors: 0 };
    const byType: Record<string, number> = {};
    const byOperation: Record<string, number> = {};
    for (const e of this._errors) {
      byType[e.error_type] = (byType[e.error_type] ?? 0) + 1;
      byOperation[e.name] = (byOperation[e.name] ?? 0) + 1;
    }
    return { total_errors: this._errors.length, by_type: byType, by_operation: byOperation };
  }

  /** Summary of all collected metrics: latency, tokens, errors and custom metrics. */
  getSummary(): MetricsSummary {
    const custom: Record<string, CustomMetricSummary> = {};
    for (const [name, values] of Object.entries(this._custom_metrics)) {
      if (values.length) {
        custom[name] = {
          count: values.length,
          sum: floatSum(values),
          mean: floatSum(values) / values.length,
        };
      }
    }
    return {
      latency: this.getLatencyStats(),
      tokens: this.getTokenStats(),
      errors: this.getErrorStats(),
      custom,
    };
  }

  /**
   * Report all collected metrics to an observability trace: metadata with a per-model breakdown,
   * tags for filtering, scores for key metrics and a `metrics_reported` audit event.
   */
  reportToTrace(trace: MetricsTrace, options: ReportToTraceOptions = {}): void {
    const {
      include_latency = true,
      include_tokens = true,
      include_errors = true,
      include_custom = true,
    } = options;
    const tokenStats: Partial<TokenStats> = include_tokens ? this.getTokenStats() : {};
    const latencyStats: Partial<LatencyStats> = include_latency ? this.getLatencyStats() : {};
    const errorStats: Partial<ErrorStats> = include_errors ? this.getErrorStats() : {};
    const latencyCount = latencyStats.count ?? 0;
    const totalErrors = errorStats.total_errors ?? 0;
    const byModel = include_tokens && tokenStats.by_model ? tokenStats.by_model : null;
    const hasModels = byModel !== null && Object.keys(byModel).length > 0;

    const metadata: Record<string, unknown> = { metrics_summary: this.getSummary() };
    if (hasModels) {
      const breakdown: Record<string, unknown> = {};
      for (const [model, u] of Object.entries(byModel)) {
        breakdown[model] = {
          prompt_tokens: u.prompt_tokens,
          completion_tokens: u.completion_tokens,
          total_tokens: u.total_tokens,
          cost_usd: pyRound(u.cost_usd ?? 0.0, 6),
          call_count: u.call_count ?? 0,
        };
      }
      metadata.model_usage = breakdown;
      metadata.total_cost_usd = pyRound(tokenStats.estimated_cost_usd ?? 0.0, 6);
      metadata.total_tokens = tokenStats.total_tokens ?? 0;
      metadata.model_count = tokenStats.model_count ?? 0;
    }
    if (include_latency && latencyCount > 0) {
      metadata.latency = {
        count: latencyCount,
        mean_ms: pyRound(need(latencyStats as LatencyStats, "mean_ms"), 2),
        p95_ms: pyRound(need(latencyStats as LatencyStats, "p95_ms"), 2),
        p99_ms: pyRound(need(latencyStats as LatencyStats, "p99_ms"), 2),
      };
    }
    if (include_errors && totalErrors > 0) {
      metadata.errors = {
        total: totalErrors,
        by_type: errorStats.by_type ?? {},
        by_operation: errorStats.by_operation ?? {},
      };
    }
    trace.update({ metadata });

    const tags = ["metrics-reported"];
    if ((tokenStats.total_tokens ?? 0) > 0) tags.push("has-llm-usage");
    if (totalErrors > 0) tags.push("has-errors");
    if (latencyCount > 0) tags.push("has-latency");
    if (hasModels) {
      for (const model of Object.keys(byModel)) {
        if (model && model !== "unknown") {
          tags.push(`provider:${model.includes("/") ? model.split("/")[0] : "openai"}`);
          tags.push(`model:${model}`);
        }
      }
    }
    trace.update({ tags });

    if (include_latency && latencyCount > 0) {
      const l = latencyStats as LatencyStats;
      trace.score("latency_mean_ms", need(l, "mean_ms"), { comment: "Mean latency in ms" });
      trace.score("latency_p95_ms", need(l, "p95_ms"), { comment: "P95 latency in ms" });
      trace.score("latency_p99_ms", need(l, "p99_ms"), { comment: "P99 latency in ms" });
    }
    if (include_tokens && (tokenStats.total_tokens ?? 0) > 0) {
      const t = tokenStats as TokenStats;
      trace.score("total_tokens", t.total_tokens, {
        comment: "Total tokens used across all models",
      });
      trace.score("total_prompt_tokens", t.total_prompt_tokens, { comment: "Total prompt tokens" });
      trace.score("total_completion_tokens", t.total_completion_tokens, {
        comment: "Total completion tokens",
      });
      if (t.estimated_cost_usd) {
        trace.score("total_cost_usd", t.estimated_cost_usd, {
          comment: "Total estimated cost in USD",
        });
      }
      for (const [model, u] of hasModels ? Object.entries(byModel) : []) {
        if (!model) continue;
        const safe = model.replaceAll("/", "_").replaceAll("-", "_");
        trace.score(`tokens_${safe}`, u.total_tokens, { comment: `Tokens used for ${model}` });
        trace.score(`prompt_tokens_${safe}`, u.prompt_tokens, {
          comment: `Prompt tokens for ${model}`,
        });
        trace.score(`completion_tokens_${safe}`, u.completion_tokens, {
          comment: `Completion tokens for ${model}`,
        });
        const cost = u.cost_usd ?? 0.0;
        if (cost > 0) {
          trace.score(`cost_${safe}_usd`, pyRound(cost, 6), {
            comment: `Cost for ${model} in USD`,
          });
        }
        const calls = u.call_count ?? 0;
        if (calls > 0) {
          trace.score(`calls_${safe}`, calls, { comment: `Number of calls to ${model}` });
        }
      }
    }
    if (include_errors) {
      trace.score("error_count", totalErrors, { comment: "Total errors encountered" });
      for (const [type, count] of Object.entries(errorStats.by_type ?? {})) {
        trace.score(`error_${type.toLowerCase()}`, count, { comment: `Count of ${type} errors` });
      }
    }
    if (include_custom) {
      for (const [name, values] of Object.entries(this._custom_metrics)) {
        if (values.length)
          trace.score(name, floatSum(values), { comment: `Custom metric: ${name}` });
      }
    }
    trace.event("metrics_reported", {
      input: { summary: this.getSummary() },
      output: { status: "success" },
      metadata: { timestamp: pyIsoNow() },
    });
  }

  /** Report metrics directly to the observability providers as scores on a trace. */
  reportToProviders(traceId: string, observationId: string | null = null): void {
    try {
      const manager = providerManager.getProviderManager();
      if (!manager?.isEnabled) {
        logger.warning("Cannot report metrics: Provider manager not available");
        return;
      }
      const base = { trace_id: traceId, observation_id: observationId };
      const stats = this.getLatencyStats();
      if (stats.count > 0) {
        manager.score({ ...base, name: "latency_mean_ms", value: need(stats, "mean_ms") });
      }
      const tokenStats = this.getTokenStats();
      if (tokenStats.total_tokens > 0) {
        manager.score({ ...base, name: "total_tokens", value: tokenStats.total_tokens });
      }
      manager.score({ ...base, name: "error_count", value: this.getErrorStats().total_errors });
    } catch (e) {
      logger.warning("Failed to report metrics to providers: %s", e);
    }
  }
}
