// TS-only: the compact latency/token history (recordLatency and the runner's _addTokenUsage keep
// columns until the list is read) gives exactly what the eager object lists gave: on generated
// sequences of records, reads (with mutations of the records read), resets and list assignments,
// every stats method, the summary and the lists themselves equal a reference copy of the previous
// eager implementation, past the history limit too.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { METRICS_HISTORY_LIMIT, MetricsCollector } from "../../../src/metrics/collector.js";
import { LatencyMetric, TokenUsageMetric } from "../../../src/metrics/types.js";

/** The previous implementation (object lists), reduced to what these operations touch. */
class Eager {
  _latencies: LatencyMetric[] = [];
  _token_usage: TokenUsageMetric[] = [];
  private add<T>(list: T[], item: T): void {
    if (list.push(item) > METRICS_HISTORY_LIMIT)
      list.splice(0, list.length - METRICS_HISTORY_LIMIT);
  }
  recordLatency(name: string, ms: number, metadata?: Record<string, unknown> | null): void {
    this.add(this._latencies, new LatencyMetric(name, 0, 0, ms, metadata || {}));
  }
  trackTokens(
    name: string,
    o: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number | null;
      model?: string | null;
    },
  ) {
    const p = o.prompt_tokens ?? 0;
    const c = o.completion_tokens ?? 0;
    const m = new TokenUsageMetric(name, {
      prompt_tokens: p,
      completion_tokens: c,
      total_tokens: o.total_tokens ?? p + c,
      model: o.model ?? null,
    });
    this.add(this._token_usage, m);
    return m;
  }
}

const name = fc.constantFrom("agent_run_e2e", "tool_x", "op", "");
const num = fc.oneof(
  fc.integer({ min: 0, max: 5000 }),
  fc.double({ noNaN: false }),
  fc.constant(-0),
);
const model = fc.oneof(
  fc.constant(null),
  fc.constantFrom("gpt-4o-mini", "claude-sonnet-4.5", "auto/mid", "x", ""),
);
const meta = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.dictionary(fc.string({ maxLength: 4 }), fc.jsonValue(), { maxKeys: 2 }),
);
const tokens = fc.record(
  {
    prompt_tokens: num,
    completion_tokens: num,
    total_tokens: fc.oneof(num, fc.constant(null)),
    model,
  },
  { requiredKeys: [] },
);
const op = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.tuple(
      fc.constant("latency"),
      name,
      fc.oneof(num, fc.constant(null), fc.constant(undefined)),
      meta,
    ),
  },
  { weight: 6, arbitrary: fc.tuple(fc.constant("runTokens"), name, tokens) },
  { weight: 2, arbitrary: fc.tuple(fc.constant("tokens"), name, tokens) },
  { weight: 1, arbitrary: fc.tuple(fc.constant("readAndMutate"), fc.nat(), num) },
  { weight: 1, arbitrary: fc.tuple(fc.constant("reset")) },
);

function apply(e: Eager, c: MetricsCollector, o: unknown[]): void {
  switch (o[0]) {
    case "latency":
      e.recordLatency(o[1] as string, o[2] as number, o[3] as Record<string, unknown>);
      c.recordLatency(o[1] as string, o[2] as number, o[3] as Record<string, unknown>);
      break;
    case "runTokens":
      e.trackTokens(o[1] as string, o[2] as object);
      c._addTokenUsage(o[1] as string, o[2] as object);
      break;
    case "tokens":
      e.trackTokens(o[1] as string, o[2] as object);
      c.trackTokens(o[1] as string, o[2] as object);
      break;
    case "readAndMutate": {
      // Reading the lists hands them out; a mutation through them must stick, as on the eager lists.
      for (const [a, b] of [
        [e._latencies, c._latencies],
        [e._token_usage, c._token_usage],
      ] as const) {
        expect(b).toEqual(a);
        if (a.length) {
          const i = (o[1] as number) % a.length;
          const k = a === e._latencies ? "duration_ms" : "prompt_tokens";
          (a[i] as unknown as Record<string, unknown>)[k] = o[2];
          (b[i] as unknown as Record<string, unknown>)[k] = o[2];
        }
      }
      break;
    }
    case "reset":
      e._latencies.length = 0;
      e._token_usage.length = 0;
      c.reset();
      break;
  }
}

describe("compact metrics history", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T12:00:00.123Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("matches the eager lists on generated operations", () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 60 }), fc.integer({ min: 0, max: 3 }), (ops, extra) => {
        const e = new Eager();
        const c = new MetricsCollector();
        for (const o of ops) apply(e, c, o);
        const ref = new MetricsCollector();
        ref._latencies = e._latencies;
        ref._token_usage = e._token_usage;
        expect(c.getLatencyStats()).toEqual(ref.getLatencyStats());
        for (const n of ["agent_run_e2e", "op", "missing"])
          expect(c.getLatencyStats(n)).toEqual(ref.getLatencyStats(n));
        expect(c.getTokenStats()).toEqual(ref.getTokenStats());
        expect(c.getSummary()).toEqual(ref.getSummary());
        expect(c._latencies).toEqual(e._latencies);
        expect(c._token_usage).toEqual(e._token_usage);
        for (const r of c._token_usage) expect(r.timestamp).toBeInstanceOf(Date);
        // still identical after more records once the lists were handed out
        for (let i = 0; i < extra; i++)
          apply(e, c, ["runTokens", "agent_run", { prompt_tokens: i, model: "m" }]);
        expect(c._token_usage).toEqual(e._token_usage);
      }),
      { numRuns: 300 },
    );
  });

  it("keeps the limit and the order past METRICS_HISTORY_LIMIT, compact and mixed", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 300 }), fc.boolean(), (extra, mix) => {
        const e = new Eager();
        const c = new MetricsCollector();
        for (let i = 0; i < METRICS_HISTORY_LIMIT + extra; i++) {
          const o =
            mix && i % 7 === 0
              ? ["tokens", "t", { prompt_tokens: i, model: "gpt-4o" }]
              : [
                  "runTokens",
                  "agent_run",
                  { prompt_tokens: i, completion_tokens: 1, model: "gpt-4o-mini" },
                ];
          apply(e, c, o);
          apply(e, c, ["latency", "agent_run_e2e", i, { agent_name: "a", run_id: `r${i}` }]);
        }
        const ref = new MetricsCollector();
        ref._latencies = e._latencies;
        ref._token_usage = e._token_usage;
        expect(c.getSummary()).toEqual(ref.getSummary());
        expect(c._latencies).toEqual(e._latencies);
        expect(c._token_usage).toEqual(e._token_usage);
      }),
      { numRuns: 15 },
    );
  });

  it("a subclass overriding trackTokens still sees the runner's usage", () => {
    const seen: string[] = [];
    class Spy extends MetricsCollector {
      override trackTokens(n: string, o = {}): TokenUsageMetric {
        seen.push(n);
        return super.trackTokens(n, o);
      }
    }
    const s = new Spy();
    s._addTokenUsage("agent_run", { prompt_tokens: 1, model: "m" });
    expect(seen).toEqual(["agent_run"]);
    expect(s._token_usage).toHaveLength(1);
  });
});
