// observability-metrics conformance: fixtures/observability-metrics against the metrics collector
// and exporters of @shyftlabs/continuum-observability (06-WP6).
import { pyIsoNow } from "@shyftlabs/continuum-core";
import {
  JSONFileExporter,
  LatencyMetric,
  MetricsCollector,
  PrometheusExporter,
  StatsD_Exporter,
} from "@shyftlabs/continuum-observability";
import { vi } from "vitest";
import { defineArea } from "./cases.js";

type Op = [string, string, ...unknown[]];

/** Replays a generated op list (see generate_observability_metrics.py) on a fresh collector. */
export function collector(ops: Op[]): MetricsCollector {
  const mc = new MetricsCollector();
  for (const [kind, name, a, b] of ops) {
    if (kind === "latency") mc.recordLatency(name, a as number);
    else if (kind === "open_latency") mc.addLatency(new LatencyMetric(name, 0));
    else if (kind === "tokens") mc.trackTokens(name, a as object);
    else if (kind === "error")
      mc.trackError(name, Object.assign(new Error(b as string), { name: a }));
    else if (kind === "metric") mc.recordMetric(name, a as number);
    else if (a === undefined) mc.increment(name);
    else mc.increment(name, a as number);
  }
  return mc;
}

function at<T>(nowMs: number, fn: () => T): T {
  vi.useFakeTimers({ toFake: ["Date"], now: nowMs });
  try {
    return fn();
  } finally {
    vi.useRealTimers();
  }
}

defineArea("observability-metrics", {
  summary: (i) => collector(i.ops).getSummary(),
  prometheus: (i) =>
    new PrometheusExporter("http://localhost:9091")._formatPrometheusMetrics(
      collector(i.ops).getSummary(),
    ),
  statsd: (i) =>
    new StatsD_Exporter({ prefix: i.prefix })._formatMessages(collector(i.ops).getSummary()),
  "json-file": (i) =>
    at(i.now_ms, () =>
      new JSONFileExporter("metrics.json", { append: i.append, pretty: i.pretty })._render(
        i.existing,
        {
          timestamp: pyIsoNow(),
          metrics: collector(i.ops).getSummary(),
        },
      ),
    ),
  "report-to-trace": (i) =>
    at(i.now_ms, () => {
      const calls: unknown[] = [];
      collector(i.ops).reportToTrace(
        {
          update: (o) => calls.push(["update", o]),
          score: (name, value, o) => calls.push(["score", { name, value, ...o }]),
          event: (name, o) => calls.push(["event", { name, ...o }]),
        },
        i.flags,
      );
      return calls;
    }),
});
