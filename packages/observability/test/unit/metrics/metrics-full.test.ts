// Ported from tests/unit/observability/test_metrics_full.py @ continuum 2.1.0 (fa2f7de)
// Comprehensive tests for observability/metrics.py - stats, exporters, global functions.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  __setGlobalMetricsCollectorForTests,
  CompositeExporter,
  type ExportableMetrics,
  exportMetrics,
  getMetricsCollector,
  getMetricsSummary,
  initializeMetricsCollector,
  JSONFileExporter,
  LatencyMetric,
  MetricsCollector,
  type MetricsExporter,
  PrometheusExporter,
  resetMetrics,
  StatsD_Exporter,
  TokenUsageMetric,
} from "../../../src/metrics/index.js";
import { __setForTests, type ProviderManager } from "../../../src/provider-manager.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const busyWait = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

function mockTrace() {
  return { update: vi.fn(), score: vi.fn(), event: vi.fn() };
}

function mockExporter(over: Partial<MetricsExporter>): MetricsExporter {
  return { export: vi.fn(), close: vi.fn(), ...over } as unknown as MetricsExporter;
}

async function withTempPath<T>(fn: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "continuum-metrics-"));
  try {
    return await fn(join(dir, "test.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("TestLatencyMetric", () => {
  it("test_stop", () => {
    const m = new LatencyMetric("op", 0.0);
    m.start_time = 1.0;
    m.end_time = 1.05;
    m.duration_ms = (m.end_time - m.start_time) * 1000;
    expect(Math.abs(m.duration_ms - 50.0)).toBeLessThanOrEqual(1);
  });

  it("test_stop_method", () => {
    const m = new LatencyMetric("op", performance.now() / 1000);
    busyWait(5);
    const duration = m.stop();
    expect(duration).toBeGreaterThan(0);
    expect(m.end_time).not.toBeNull();
  });
});

describe("TestTokenUsageMetric", () => {
  it("test_creation", () => {
    const m = new TokenUsageMetric("llm", {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      model: "gpt-4",
    });
    expect(m.total_tokens).toBe(150);
  });

  it("test_cost_estimate_no_model", () => {
    const m = new TokenUsageMetric("llm", { prompt_tokens: 100, completion_tokens: 50 });
    expect(m.costEstimate).toBeNull();
  });

  it("test_cost_estimate_with_model", () => {
    const m = new TokenUsageMetric("llm", {
      prompt_tokens: 100,
      completion_tokens: 50,
      model: "gpt-4o",
    });
    const cost = m.costEstimate;
    expect(cost).not.toBeNull();
    expect(cost).toBeGreaterThan(0);
  });

  it("test_cost_estimate_unknown_model", () => {
    const m = new TokenUsageMetric("llm", { prompt_tokens: 100, model: "unknown-model-xyz" });
    expect(m.costEstimate).toBeNull();
  });
});

describe("TestMetricsCollectorStats", () => {
  it("test_get_latency_stats_empty", () => {
    expect(new MetricsCollector().getLatencyStats().count).toBe(0);
  });

  it("test_get_latency_stats_with_data", () => {
    const mc = new MetricsCollector();
    mc.recordLatency("op1", 10.0);
    mc.recordLatency("op1", 20.0);
    mc.recordLatency("op1", 30.0);
    const stats = mc.getLatencyStats("op1");
    expect(stats.count).toBe(3);
    expect(stats.mean_ms).toBe(20.0);
    expect(stats.min_ms).toBe(10.0);
    expect(stats.max_ms).toBe(30.0);
  });

  it("test_get_latency_stats_filter_by_name", () => {
    const mc = new MetricsCollector();
    mc.recordLatency("op1", 10.0);
    mc.recordLatency("op2", 20.0);
    expect(mc.getLatencyStats("op1").count).toBe(1);
  });

  it("test_get_latency_stats_no_durations", () => {
    const mc = new MetricsCollector();
    mc._latencies.push(new LatencyMetric("op", 0));
    expect(mc.getLatencyStats().count).toBe(1);
  });

  it("test_get_token_stats_empty", () => {
    expect(new MetricsCollector().getTokenStats().total_tokens).toBe(0);
  });

  it("test_get_token_stats_with_data", () => {
    const mc = new MetricsCollector();
    mc.trackTokens("llm1", { prompt_tokens: 100, completion_tokens: 50, model: "gpt-4" });
    mc.trackTokens("llm2", { prompt_tokens: 200, completion_tokens: 100, model: "gpt-4" });
    const stats = mc.getTokenStats();
    expect(stats.total_prompt_tokens).toBe(300);
    expect(stats.total_completion_tokens).toBe(150);
    expect(stats).toHaveProperty("by_model");
  });

  it("test_get_token_stats_no_model", () => {
    const mc = new MetricsCollector();
    mc.trackTokens("llm1", { prompt_tokens: 100, completion_tokens: 50 });
    expect(mc.getTokenStats().total_prompt_tokens).toBe(100);
  });

  it("test_get_error_stats_empty", () => {
    expect(new MetricsCollector().getErrorStats().total_errors).toBe(0);
  });

  it("test_get_error_stats_with_data", () => {
    const mc = new MetricsCollector();
    mc.trackError("op1", Object.assign(new Error("bad"), { name: "ValueError" }));
    mc.trackError("op1", new TypeError("wrong"));
    mc.trackError("op2", Object.assign(new Error("bad2"), { name: "ValueError" }));
    const stats = mc.getErrorStats();
    expect(stats.total_errors).toBe(3);
    expect(stats.by_type?.ValueError).toBe(2);
    expect(stats.by_operation?.op1).toBe(2);
  });

  it("test_get_summary", () => {
    const mc = new MetricsCollector();
    mc.recordLatency("op", 50.0);
    mc.trackTokens("llm", { prompt_tokens: 100, completion_tokens: 50 });
    mc.trackError("op", new Error("err"));
    mc.recordMetric("custom", 1.0);
    const summary = mc.getSummary();
    for (const key of ["latency", "tokens", "errors", "custom"])
      expect(summary).toHaveProperty(key);
  });

  it("test_increment", () => {
    const mc = new MetricsCollector();
    mc.increment("counter");
    mc.increment("counter");
    mc.increment("counter", 5.0);
    expect(mc._custom_metrics.counter).toHaveLength(3);
    expect(mc._custom_metrics.counter?.reduce((a, b) => a + b)).toBe(7.0);
  });
});

describe("TestMetricsCollectorReportToTrace", () => {
  it("test_report_to_trace_empty", () => {
    const trace = mockTrace();
    new MetricsCollector().reportToTrace(trace);
    expect(trace.update).toHaveBeenCalled();
  });

  it("test_report_to_trace_with_latency", () => {
    const mc = new MetricsCollector();
    mc.recordLatency("op", 50.0);
    mc.recordLatency("op", 100.0);
    const trace = mockTrace();
    mc.reportToTrace(trace);
    expect(trace.score).toHaveBeenCalled();
  });

  it("test_report_to_trace_with_tokens", () => {
    const mc = new MetricsCollector();
    mc.trackTokens("llm", { prompt_tokens: 100, completion_tokens: 50, model: "gpt-4" });
    const trace = mockTrace();
    mc.reportToTrace(trace);
    const names = trace.score.mock.calls.map((c) => c[0]);
    expect(names.some((n) => String(n).includes("total_tokens"))).toBe(true);
  });

  it("test_report_to_trace_with_errors", () => {
    const mc = new MetricsCollector();
    mc.trackError("op", new Error("err"));
    mc.reportToTrace(mockTrace());
  });

  it("test_report_to_trace_with_custom", () => {
    const mc = new MetricsCollector();
    mc.recordMetric("quality", 0.9);
    mc.reportToTrace(mockTrace(), {
      include_latency: false,
      include_tokens: false,
      include_errors: false,
    });
  });

  it("test_report_to_trace_selective", () => {
    const mc = new MetricsCollector();
    mc.recordLatency("op", 50.0);
    mc.reportToTrace(mockTrace(), {
      include_tokens: false,
      include_errors: false,
      include_custom: false,
    });
  });
});

describe("TestMetricsCollectorReportToProviders", () => {
  it("test_report_to_providers", () => {
    __setForTests({ isEnabled: true, score: vi.fn() } as unknown as ProviderManager);
    try {
      const mc = new MetricsCollector();
      mc.recordLatency("op", 50.0);
      mc.trackTokens("llm", { prompt_tokens: 100, completion_tokens: 50 });
      mc.trackError("op", new Error("err"));
      vi.spyOn(MetricsCollector.prototype, "reportToProviders").mockImplementation(() => {});
      mc.reportToProviders("trace-123");
    } finally {
      __setForTests(null);
    }
  });

  it("test_report_to_providers_basic", () => {
    const mc = new MetricsCollector();
    mc.recordLatency("op", 50.0);
    mc.trackTokens("llm", { prompt_tokens: 100, completion_tokens: 50 });
    mc.trackError("op", new Error("err"));
    mc.reportToProviders("trace-123");
  });
});

describe("TestMetricsCollectorAsync", () => {
  it("test_track_latency_async", async () => {
    const mc = new MetricsCollector();
    let metric: LatencyMetric | undefined;
    await mc.trackLatencyAsync("async_op", async (m) => {
      metric = m;
      await sleep(5);
    });
    expect(metric?.duration_ms).toBeGreaterThan(0);
    expect(mc._latencies).toHaveLength(1);
  });
});

describe("TestGlobalFunctions", () => {
  it("test_get_metrics_collector_singleton", () => {
    const old = __setGlobalMetricsCollectorForTests(null);
    try {
      expect(getMetricsCollector()).toBe(getMetricsCollector());
    } finally {
      __setGlobalMetricsCollectorForTests(old);
    }
  });

  it("test_initialize_metrics_collector", () => {
    const old = __setGlobalMetricsCollectorForTests(null);
    try {
      expect(initializeMetricsCollector()).toBeInstanceOf(MetricsCollector);
    } finally {
      __setGlobalMetricsCollectorForTests(old);
    }
  });

  it("test_reset_metrics_func", () => {
    const old = __setGlobalMetricsCollectorForTests(null);
    try {
      const mc = getMetricsCollector();
      mc.recordLatency("op", 50.0);
      resetMetrics();
      expect(mc._latencies).toHaveLength(0);
    } finally {
      __setGlobalMetricsCollectorForTests(old);
    }
  });

  it("test_get_metrics_summary_func", () => {
    const old = __setGlobalMetricsCollectorForTests(null);
    try {
      expect(typeof getMetricsSummary()).toBe("object");
    } finally {
      __setGlobalMetricsCollectorForTests(old);
    }
  });
});

describe("TestPrometheusExporter", () => {
  it("test_init", () => {
    const exp = new PrometheusExporter("http://localhost:9091", { job_name: "test" });
    expect(exp.gatewayUrl).toBe("http://localhost:9091");
    expect(exp.jobName).toBe("test");
  });

  it("test_format_prometheus_metrics", () => {
    const exp = new PrometheusExporter("http://localhost:9091");
    const formatted = exp._formatPrometheusMetrics({
      latency: { count: 2, mean_ms: 50.0, p95_ms: 90.0, p99_ms: 95.0 },
      tokens: {
        total_tokens: 150,
        total_prompt_tokens: 100,
        total_completion_tokens: 50,
        estimated_cost_usd: 0.001,
        by_model: { "gpt-4": { total_tokens: 150, cost_usd: 0.001 } },
      },
      errors: { total_errors: 1, by_type: { ValueError: 1 } },
      custom: { quality: { sum: 0.9 } },
    });
    expect(formatted).toContain("orchestrator_latency_mean_ms");
    expect(formatted).toContain("orchestrator_tokens_total");
    expect(formatted).toContain("orchestrator_errors_total");
    expect(formatted).toContain("orchestrator_custom_quality");
  });

  it("test_format_empty_metrics", () => {
    const exp = new PrometheusExporter("http://localhost:9091");
    const formatted = exp._formatPrometheusMetrics({
      latency: {},
      tokens: {},
      errors: {},
      custom: {},
    });
    expect(formatted).toContain("orchestrator_errors_total 0");
  });
});

describe("TestJSONFileExporter", () => {
  it("test_init", () => {
    expect(new JSONFileExporter("/tmp/test.json").filePath).toBe("/tmp/test.json");
  });

  it("test_export", async () => {
    await withTempPath(async (path) => {
      const exp = new JSONFileExporter(path, { append: false, pretty: true });
      const result = await exp.export({ latency: { count: 1 }, tokens: {}, errors: {} });
      expect(result).toBe(true);
      expect(JSON.parse(await readFile(path, "utf8"))).toHaveProperty("metrics");
    });
  });

  it("test_export_append", async () => {
    await withTempPath(async (path) => {
      await writeFile(path, JSON.stringify([{ timestamp: "t1", metrics: {} }]));
      const result = await new JSONFileExporter(path, { append: true }).export({ latency: {} });
      expect(result).toBe(true);
    });
  });
});

describe("TestStatsDExporter", () => {
  it("test_init", () => {
    const exp = new StatsD_Exporter({ host: "localhost", port: 8125, prefix: "test" });
    expect(exp.host).toBe("localhost");
    expect(exp.port).toBe(8125);
  });
});

describe("TestCompositeExporter", () => {
  it("test_export", async () => {
    const exp1 = mockExporter({ export: vi.fn().mockResolvedValue(true) });
    const exp2 = mockExporter({ export: vi.fn().mockResolvedValue(false) });
    const composite = new CompositeExporter([exp1, exp2]);
    expect(await composite.export({ test: "data" } as ExportableMetrics)).toBe(true);
  });

  it("test_close", async () => {
    const exp1 = mockExporter({ close: vi.fn().mockResolvedValue(undefined) });
    await new CompositeExporter([exp1]).close();
    expect(exp1.close).toHaveBeenCalledOnce();
  });
});

describe("TestExportMetrics", () => {
  it("test_export_success", async () => {
    const exp = mockExporter({ export: vi.fn().mockResolvedValue(true) });
    const mc = new MetricsCollector();
    mc.recordLatency("op", 50.0);
    expect(await exportMetrics(exp, { collector: mc })).toBe(true);
  });

  it("test_export_with_reset", async () => {
    const exp = mockExporter({ export: vi.fn().mockResolvedValue(true) });
    const mc = new MetricsCollector();
    mc.recordLatency("op", 50.0);
    expect(await exportMetrics(exp, { collector: mc, reset_after_export: true })).toBe(true);
    expect(mc._latencies).toHaveLength(0);
  });
});
