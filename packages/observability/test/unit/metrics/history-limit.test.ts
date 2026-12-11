// TS-only: the collector keeps at most METRICS_HISTORY_LIMIT entries per list, newest last, so a
// long-lived process that runs agents forever (one latency + one token metric per run) stays bounded.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { METRICS_HISTORY_LIMIT, MetricsCollector } from "../../../src/metrics/collector.js";

describe("MetricsCollector history limit", () => {
  it("drops the oldest entries past the limit in every list", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 3000 }), (extra) => {
        const mc = new MetricsCollector();
        const n = METRICS_HISTORY_LIMIT + extra;
        for (let i = 0; i < n; i++) {
          mc.recordLatency("agent_run_e2e", i);
          mc.trackTokens("agent_run", { prompt_tokens: i, completion_tokens: 1, model: "gpt-4o" });
          mc.trackError("agent_run", new Error(String(i)));
          mc.recordMetric("c", i);
        }
        const lists = [mc._latencies, mc._token_usage, mc._errors, mc._custom_metrics.c ?? []];
        for (const list of lists) expect(list.length).toBe(METRICS_HISTORY_LIMIT);
        expect(mc._latencies[0]?.duration_ms).toBe(n - METRICS_HISTORY_LIMIT);
        expect(mc._latencies.at(-1)?.duration_ms).toBe(n - 1);
        expect(mc._token_usage.at(-1)?.prompt_tokens).toBe(n - 1);
        expect(mc._custom_metrics.c?.at(-1)).toBe(n - 1);
        expect(mc.getLatencyStats().count).toBe(METRICS_HISTORY_LIMIT);
      }),
      { numRuns: 5 },
    );
  });
});
