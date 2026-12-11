// The global MetricsCollector accessors of continuum/observability/metrics.py (spec 06 §3.7).
import { getLogger } from "@shyftlabs/continuum-core";
import { MetricsCollector, type MetricsSummary } from "./collector.js";

const logger = getLogger("continuum.observability.metrics");

let globalCollector: MetricsCollector | null = null;

/** The global MetricsCollector, created on first use. */
export function getMetricsCollector(): MetricsCollector {
  if (globalCollector === null) {
    globalCollector = new MetricsCollector();
    logger.debug("Global MetricsCollector initialized");
  }
  return globalCollector;
}

/** Initialize (always replace) the global MetricsCollector. */
export function initializeMetricsCollector(): MetricsCollector {
  globalCollector = new MetricsCollector();
  logger.info("Global MetricsCollector initialized");
  return globalCollector;
}

/** Reset all metrics in the global collector. */
export function resetMetrics(): void {
  getMetricsCollector().reset();
  logger.debug("Global metrics reset");
}

/** A summary of all collected metrics from the global collector. */
export function getMetricsSummary(): MetricsSummary {
  return getMetricsCollector().getSummary();
}

/** Test hook (Python tests poke `_global_metrics_collector`): set the global, return the old one. */
export function __setGlobalMetricsCollectorForTests(
  collector: MetricsCollector | null,
): MetricsCollector | null {
  const old = globalCollector;
  globalCollector = collector;
  return old;
}
