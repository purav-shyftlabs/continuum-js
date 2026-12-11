// TS-only: the incident desk has no Python pytest file. data.py is checked against golden vectors
// from the real Python (test/fixtures/python.json, from gen_fixtures.py) and by property tests:
// every generator is deterministic per seed and GROUND_TRUTH matches the data it is computed from.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ANSWER_RUNBOOK_ID,
  formatRunbookResults,
  GROUND_TRUTH,
  generateFailedOrders,
  generateLogs,
  generatePostmortem,
  generateRunbookResults,
  INCIDENT_TOKENS,
  ordersGroundTruth,
  POSTMORTEM_IMPACT_FACT,
  SERVICE_YAML,
  ts,
  wrap,
} from "../src/data.ts";
import python from "./fixtures/python.json" with { type: "json" };

const py = python.data;
const runs = { numRuns: 25 } as const;
const seed = fc.string({ minLength: 1, maxLength: 24 });
const service = fc.constantFrom("checkout-api", "payments-svc");

describe("constants match the Python data module", () => {
  it("fixtures, needles and ground truth", () => {
    expect(SERVICE_YAML).toBe(py.SERVICE_YAML);
    expect(INCIDENT_TOKENS).toEqual(py.INCIDENT_TOKENS);
    expect(POSTMORTEM_IMPACT_FACT).toBe(py.POSTMORTEM_IMPACT_FACT);
    expect(ANSWER_RUNBOOK_ID).toBe(py.ANSWER_RUNBOOK_ID);
    // Same planted values, so the PRNG change does not move the ground truth.
    expect(GROUND_TRUTH).toEqual(py.GROUND_TRUTH);
  });

  it("shapes and sizes", () => {
    expect(Object.keys(generateFailedOrders()[0] ?? {})).toEqual(py.orders_keys);
    expect(Object.keys(generateRunbookResults("q")[0] ?? {})).toEqual(py.runbook_keys);
    expect(generateLogs().split("\n")).toHaveLength(py.logs_line_count);
    expect(generateFailedOrders()).toHaveLength(py.orders_count);
    expect(formatRunbookResults("q").split("\n")).toHaveLength(py.runbook_lines);
    expect(formatRunbookResults("pool's").split("\n")[0]).toBe(py.runbook_header);
  });

  it("ts() matches _ts on the golden vectors", () => {
    for (const [x, want] of py.ts_vectors) expect(ts(x as number)).toBe(want);
  });

  it("wrap() matches textwrap.fill(width=90) on the postmortem sentences", () => {
    for (const [text, want] of py.wrap_vectors) expect(wrap(text as string)).toBe(want);
  });
});

describe("generators are deterministic per seed", () => {
  it("same seed, same data", () => {
    fc.assert(
      fc.property(seed, service, (s, svc) => {
        expect(generateLogs(svc, 120, s)).toBe(generateLogs(svc, 120, s));
        expect(generateFailedOrders(s)).toEqual(generateFailedOrders(s));
        expect(formatRunbookResults("pool", s)).toBe(formatRunbookResults("pool", s));
        expect(generatePostmortem(s)).toBe(generatePostmortem(s));
      }),
      runs,
    );
  });

  it("different seeds give different rows", () => {
    fc.assert(
      fc.property(seed, seed, (a, b) => {
        fc.pre(a !== b);
        expect(generateFailedOrders(a)).not.toEqual(generateFailedOrders(b));
      }),
      runs,
    );
  });
});

describe("GROUND_TRUTH is consistent with the generated data", () => {
  it("orders: 43 rows, the planted ORD-9117 is the unique largest refund", () => {
    fc.assert(
      fc.property(seed, (s) => {
        const orders = generateFailedOrders(s);
        const gt = ordersGroundTruth(orders);
        expect(gt).toEqual(GROUND_TRUTH.orders);
        const max = Math.max(...orders.map((o) => o.refund_amount_usd));
        expect(orders.filter((o) => o.refund_amount_usd === max).map((o) => o.order_id)).toEqual([
          gt.largest_refund_order,
        ]);
        expect(max.toFixed(2)).toBe(gt.largest_refund_amount);
        for (const o of orders) {
          expect(o.refund_amount_usd).toBe(o.amount_usd);
          if (o.order_id !== gt.largest_refund_order) {
            expect(o.amount_usd).toBeGreaterThanOrEqual(18);
            expect(o.amount_usd).toBeLessThanOrEqual(940);
          }
          expect(o.gateway_txn).toMatch(/^txn_[0-9a-f]{16}$/);
        }
      }),
      runs,
    );
  });

  it("logs: the token is recorded once, at 65%, after the 12-line error cluster", () => {
    fc.assert(
      fc.property(seed, service, fc.integer({ min: 40, max: 1200 }), (s, svc, n) => {
        const lines = generateLogs(svc, n, s).split("\n");
        expect(lines).toHaveLength(n + 1);
        const token = GROUND_TRUTH.tokens[svc];
        const hits = lines.flatMap((l, i) => (l.includes(token) ? [i] : []));
        expect(hits).toEqual([Math.trunc(n * 0.65) + 1]);
        expect(lines[hits[0] as number]).toContain("INFO [audit] incident reference token");
        const errors = lines.filter((l) => l.includes("ERROR [pool] connection pool exhausted"));
        const [needle, cluster] = [Math.trunc(n * 0.65), Math.trunc(n * 0.6)];
        expect(errors).toHaveLength(needle - cluster < 12 ? 11 : 12); // the needle line wins
      }),
      runs,
    );
  });

  it("runbooks: the answer ranks first and its snippet names the remediation", () => {
    fc.assert(
      fc.property(seed, (s) => {
        const results = generateRunbookResults("pool", s);
        expect(results).toHaveLength(20);
        expect(results[0]?.id).toBe(GROUND_TRUTH.runbook_id);
        expect(results[0]?.snippet).toContain("raise pool_max_size in service.yaml");
        const scores = results.map((r) => r.score);
        expect([...scores].sort((a, b) => b - a)).toEqual(scores);
        const grep = formatRunbookResults("pool", s).split("\n").slice(1);
        for (const line of grep) expect(line).toMatch(/^[^\s:]+:\d+:/);
      }),
      runs,
    );
  });

  it("config values in GROUND_TRUTH are the ones in service.yaml", () => {
    for (const [key, value] of Object.entries(GROUND_TRUTH.config))
      expect(SERVICE_YAML).toContain(`  ${key}: ${value}\n`);
  });

  it("postmortem: ~6k words, wrapped at 90, carries the impact fact and token", () => {
    fc.assert(
      fc.property(seed, (s) => {
        const pm = generatePostmortem(s);
        expect(pm.split(/\s+/).length).toBeGreaterThanOrEqual(6000);
        for (const line of pm.split("\n")) expect(line.length).toBeLessThanOrEqual(90);
        expect(pm.replace(/\n/g, " ")).toContain(GROUND_TRUTH.postmortem_fact);
        expect(pm).toContain(GROUND_TRUTH.tokens["checkout-api"]);
        // the log detector must not see more than the one deliberate "failed"
        expect(pm.match(/ERROR|FAIL|WARN|INFO/gi) ?? []).toHaveLength(1);
      }),
      { numRuns: 10 },
    );
  });
});
