// TS-only: MetricsCollector invariants over generated data (spec 06 §3.7): stats, pricing order,
// latency tracking around sync/async/throwing work, report_to_providers, composite and export_metrics.
import { pyRound } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  __setGlobalMetricsCollectorForTests,
  CompositeExporter,
  exportMetrics,
  getMetricsCollector,
  initializeMetricsCollector,
  LatencyMetric,
  MetricsCollector,
  MetricsExporter,
  TokenUsageMetric,
} from "../../../src/metrics/index.js";
import { __setForTests, type ProviderManager } from "../../../src/provider-manager.js";

const name = fc.constantFrom("op", "llm-call", "db.query", "x");
const duration = fc.double({ min: 0, max: 1e6, noNaN: true });
const PRICES: [string, number, number][] = [
  ["gpt-4o", 0.0000025, 0.00001],
  ["gpt-3.5-turbo", 0.0000005, 0.0000015],
  ["gemini-2.5-pro", 0.00000125, 0.000005],
  ["gemini-2.5-flash", 0.0000001, 0.0000004],
  ["claude-haiku-4.5", 0.000001, 0.000005],
  ["claude-sonnet-4.5", 0.000003, 0.000015],
  ["claude-opus-4.5", 0.000015, 0.000075],
];

describe("latency stats", () => {
  it("count, order statistics and mean agree with the recorded durations", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(name, duration), { maxLength: 40 }), name, (recs, filter) => {
        const mc = new MetricsCollector();
        for (const [n, d] of recs) mc.recordLatency(n, d);
        for (const f of [null, filter]) {
          const ds = recs.filter(([n]) => !f || n === f).map(([, d]) => d);
          const s = mc.getLatencyStats(f);
          expect(s.count).toBe(ds.length);
          if (ds.length === 0) {
            expect(s).toEqual({ count: 0 });
            continue;
          }
          const sorted = [...ds].sort((a, b) => a - b);
          expect(s.min_ms).toBe(sorted[0]);
          expect(s.max_ms).toBe(sorted.at(-1));
          expect(s.p50_ms).toBe(sorted[Math.floor(ds.length / 2)]);
          const keys = ["min_ms", "p50_ms", "p95_ms", "p99_ms", "max_ms"] as const;
          for (let i = 1; i < keys.length; i++) {
            expect(s[keys[i] as "p50_ms"]).toBeGreaterThanOrEqual(
              s[keys[i - 1] as "min_ms"] as number,
            );
          }
          const mean = ds.reduce((a, b) => a + b, 0) / ds.length;
          expect(s.mean_ms).toBeCloseTo(mean, 6);
        }
      }),
    );
  });

  it("latencies without a duration count but give no statistics", () => {
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 5 }), (names) => {
        const mc = new MetricsCollector();
        for (const n of names) mc.addLatency(new LatencyMetric(n, 0));
        expect(mc.getLatencyStats()).toEqual({ count: names.length });
      }),
    );
  });
});

describe("token stats and pricing", () => {
  const usage = fc.record({
    prompt_tokens: fc.nat(10_000),
    completion_tokens: fc.nat(10_000),
    total_tokens: fc.option(fc.nat(20_000), { nil: undefined }),
    model: fc.option(fc.constantFrom("gpt-4o", "openai/gpt-4o-mini", "x/claude-opus-4.5", "zzz"), {
      nil: undefined,
    }),
  });

  it("totals, per-model breakdown and the rounded cost cover every tracked call", () => {
    fc.assert(
      fc.property(fc.array(usage, { minLength: 1, maxLength: 20 }), (calls) => {
        const mc = new MetricsCollector();
        const metrics = calls.map((c) => mc.trackTokens("llm", c));
        const s = mc.getTokenStats();
        const total = (f: (m: TokenUsageMetric) => number) => metrics.reduce((a, m) => a + f(m), 0);
        expect(s.total_prompt_tokens).toBe(total((m) => m.prompt_tokens));
        expect(s.total_completion_tokens).toBe(total((m) => m.completion_tokens));
        expect(s.total_tokens).toBe(total((m) => m.total_tokens));
        for (const m of metrics) {
          expect(m.total_tokens).toBe(
            calls[metrics.indexOf(m)]?.total_tokens ?? m.prompt_tokens + m.completion_tokens,
          );
        }
        const withModel = metrics.filter((m) => m.model);
        const byModel = Object.values(s.by_model ?? {});
        expect(byModel.reduce((a, u) => a + u.call_count, 0)).toBe(withModel.length);
        expect(s.model_count).toBe(new Set(withModel.map((m) => m.model)).size);
        const cost = total((m) => m.costEstimate ?? 0);
        expect(s.estimated_cost_usd).toBe(pyRound(cost, 6));
      }),
    );
  });

  it("the first pricing key contained in the model name wins (gpt-4o-mini costs as gpt-4o)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PRICES),
        fc.constantFrom("", "openai/", "a/b/"),
        fc.constantFrom("", "-mini", "-turbo", "-2025"),
        fc.nat(5000),
        fc.nat(5000),
        ([key, input, output], prefix, suffix, p, c) => {
          const model = `${prefix}${key}${suffix}`.toUpperCase();
          const m = new TokenUsageMetric("llm", { prompt_tokens: p, completion_tokens: c, model });
          const cost = p * input + c * output;
          expect(m.costEstimate).toBe(cost > 0 ? cost : null);
        },
      ),
    );
  });
});

describe("error stats", () => {
  it("by_type and by_operation both sum to the total", () => {
    const err = fc.constantFrom(new TypeError("t"), new RangeError("r"), new Error("e"));
    fc.assert(
      fc.property(fc.array(fc.tuple(name, err), { maxLength: 20 }), (errs) => {
        const mc = new MetricsCollector();
        for (const [n, e] of errs) mc.trackError(n, e);
        const s = mc.getErrorStats();
        expect(s.total_errors).toBe(errs.length);
        const sum = (r?: Record<string, number>) =>
          Object.values(r ?? {}).reduce((a, b) => a + b, 0);
        if (errs.length > 0) {
          expect(sum(s.by_type)).toBe(errs.length);
          expect(sum(s.by_operation)).toBe(errs.length);
        }
      }),
    );
  });
});

describe("latency tracking", () => {
  it("records exactly one stopped metric for sync, async and throwing work", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("sync", "async", "throw", "reject"),
        fc.anything(),
        async (kind, value) => {
          const mc = new MetricsCollector();
          const work = (): unknown => {
            if (kind === "throw") throw new Error("boom");
            if (kind === "reject") return Promise.reject(new Error("boom"));
            return kind === "async" ? Promise.resolve(value) : value;
          };
          let result: unknown;
          try {
            result = await mc.trackLatency("op", work, { k: 1 });
          } catch (e) {
            result = e;
          }
          if (kind === "throw" || kind === "reject") expect((result as Error).message).toBe("boom");
          else expect(result).toBe(value);
          expect(mc._latencies).toHaveLength(1);
          expect(mc._latencies[0]?.duration_ms).toBeGreaterThanOrEqual(0);
          expect(mc._latencies[0]?.metadata).toEqual({ k: 1 });
          await mc.trackLatencyAsync("op", work).catch(() => {});
          expect(mc._latencies).toHaveLength(2);
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("report_to_providers", () => {
  it("scores latency mean, total tokens and the error count on the trace", () => {
    fc.assert(
      fc.property(
        fc.array(duration, { maxLength: 4 }),
        fc.nat(3),
        fc.nat(3),
        fc.option(fc.string(), { nil: null }),
        (ds, tokens, errors, obs) => {
          const score = vi.fn();
          __setForTests({ isEnabled: true, score } as unknown as ProviderManager);
          try {
            const mc = new MetricsCollector();
            for (const d of ds) mc.recordLatency("op", d);
            for (let i = 0; i < tokens; i++) mc.trackTokens("llm", { prompt_tokens: 1 });
            for (let i = 0; i < errors; i++) mc.trackError("op", new Error("x"));
            mc.reportToProviders("trace-1", obs);
            const names = score.mock.calls.map(([o]) => o.name);
            expect(names).toEqual([
              ...(ds.length ? ["latency_mean_ms"] : []),
              ...(tokens ? ["total_tokens"] : []),
              "error_count",
            ]);
            for (const [o] of score.mock.calls) {
              expect(o).toMatchObject({ trace_id: "trace-1", observation_id: obs });
            }
            expect(score.mock.calls.at(-1)?.[0].value).toBe(errors);
          } finally {
            __setForTests(null);
          }
        },
      ),
    );
  });

  it("warns instead of throwing when the manager is disabled or a stat is missing", () => {
    const logs = captureLogs({ logger: "continuum.observability.metrics" });
    const score = vi.fn();
    __setForTests({ isEnabled: false, score } as unknown as ProviderManager);
    try {
      new MetricsCollector().reportToProviders("t");
      __setForTests({ isEnabled: true, score } as unknown as ProviderManager);
      const mc = new MetricsCollector();
      mc.addLatency(new LatencyMetric("op", 0));
      mc.reportToProviders("t");
    } finally {
      __setForTests(null);
    }
    expect(score).not.toHaveBeenCalled();
    expect(logs.text()).toEqual([
      "Cannot report metrics: Provider manager not available",
      "Failed to report metrics to providers: 'mean_ms'",
    ]);
  });
});

describe("exporters", () => {
  const outcome = fc.constantFrom<unknown>(true, false, 1, "yes", null, "throw", "sync-throw");
  const exporter = (o: unknown) =>
    ({
      export: () => {
        if (o === "sync-throw") throw new Error("x");
        return o === "throw" ? Promise.reject(new Error("x")) : Promise.resolve(o);
      },
      close: () => (o === "throw" ? Promise.reject(new Error("x")) : Promise.resolve()),
    }) as unknown as MetricsExporter;

  it("a composite succeeds iff some exporter returned exactly true, and close never throws", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(outcome, { maxLength: 6 }), async (outcomes) => {
        const c = new CompositeExporter(outcomes.map(exporter));
        expect(await c.export({})).toBe(outcomes.includes(true));
        await expect(c.close()).resolves.toBeUndefined();
      }),
    );
  });

  it("export_metrics resets the collector only after a truthy export with reset_after_export", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<unknown>(true, false, 1, 0, null),
        fc.boolean(),
        async (o, reset) => {
          const mc = new MetricsCollector();
          mc.recordLatency("op", 1.5);
          const result = await exportMetrics(exporter(o), {
            collector: mc,
            reset_after_export: reset,
          });
          expect(result).toBe(o);
          expect(mc._latencies).toHaveLength(o && reset ? 0 : 1);
        },
      ),
    );
  });

  it("export_metrics uses the global collector by default", async () => {
    const old = __setGlobalMetricsCollectorForTests(null);
    try {
      const spy = vi.fn().mockResolvedValue(true);
      getMetricsCollector().recordMetric("m", 2.5);
      await exportMetrics({ export: spy } as unknown as MetricsExporter);
      expect(spy.mock.calls[0]?.[0].custom).toEqual({ m: { count: 1, sum: 2.5, mean: 2.5 } });
      const before = getMetricsCollector();
      const replaced = initializeMetricsCollector();
      expect(replaced).not.toBe(before);
      expect(getMetricsCollector()).toBe(replaced);
    } finally {
      __setGlobalMetricsCollectorForTests(old);
    }
  });

  it("the base exporter rejects with the Python message", async () => {
    await expect(new MetricsExporter().export({})).rejects.toThrow(
      "Subclasses must implement export()",
    );
    await expect(new MetricsExporter().close()).resolves.toBeUndefined();
  });
});
