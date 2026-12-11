// Ported from playground/headroom-compression-incident-desk/data.py @ continuum 2.1.0.
//
// Deterministic synthetic incident data for the Incident Desk rig. Everything is seeded, so the
// needles and aggregates are EXACT: scripts/e2e.live.ts asserts against GROUND_TRUTH, computed
// from the generated data itself (the tests can never desync from the generators).
//
// Python seeds random.Random (Mersenne Twister) with a string; this port seeds mulberry32 with a
// hash of the same string (spec 08 §7.5). The rows differ from Python's, the shapes, sizes,
// needles and planted values do not. Each generator takes an optional seed for the property tests.
//
// Payload sizes are tuned to the Headroom sidecar's thresholds:
//   * logs         ~900 plain-text lines   → LogCompressor (lossy) + CCR marker
//   * orders       43 uniform JSON rows    → SmartCrusher lossless reformat (below the sidecar's
//                                            max_items_after_crush=50, so every row survives)
//   * runbooks     20 search results       → SearchCompressor (lossy) + CCR
//   * service.yaml one page of config      → via the `read` tool: on Headroom's
//                                            DEFAULT_EXCLUDE_TOOLS, never touched
//   * postmortem   ~6,000 words of prose   → Kompress candidate (scenario 9)
import { pyReprStr } from "@shyftlabs/continuum-core";

/** Python's `random.Random(seed)` subset used here, on a seeded mulberry32. */
export interface Rng {
  random(): number;
  randint(a: number, b: number): number;
  uniform(a: number, b: number): number;
  choice<T>(seq: readonly T[]): T;
  /** 64 random bits as 16 lowercase hex digits (`f"{rng.getrandbits(64):016x}"`). */
  hex64(): string;
}

/** A seeded PRNG: FNV-1a of the seed string feeds mulberry32. */
export function seededRng(seed: string): Rng {
  let a = 0x811c9dc5;
  for (const ch of seed) a = Math.imul(a ^ (ch.codePointAt(0) as number), 0x01000193) >>> 0;
  const random = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const u32 = (): string =>
    Math.floor(random() * 4294967296)
      .toString(16)
      .padStart(8, "0");
  return {
    random,
    randint: (lo, hi) => lo + Math.floor(random() * (hi - lo + 1)),
    uniform: (lo, hi) => lo + (hi - lo) * random(),
    choice: (seq) => seq[Math.floor(random() * seq.length)] as (typeof seq)[number],
    hex64: () => u32() + u32(),
  };
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

// --- needles ---------------------------------------------------------------
// Buried mid-log as plain INFO lines (NOT errors: error lines tend to survive lossy log
// compression; an unremarkable audit line gets crushed away, which is what forces the model to
// call continuum_headroom_retrieve).
export const INCIDENT_TOKENS: Readonly<Record<"checkout-api" | "payments-svc", string>> = {
  "checkout-api": "AMBER-FALCON-4413",
  "payments-svc": "CRIMSON-OTTER-9021",
};

export const POSTMORTEM_IMPACT_FACT = "4,127 checkout attempts failed";

// --- logs (LogCompressor + CCR) --------------------------------------------

const NOISE_TEMPLATES = [
  "INFO [http] {m} GET /api/v1/orders/{rid} 200 in {ms}ms",
  "INFO [http] {m} POST /api/v1/checkout 201 in {ms}ms",
  "INFO [cache] {m} hit key=cart:{rid} ttl={ms}s",
  "INFO [cache] {m} miss key=price:{rid} — fetched upstream in {ms}ms",
  "INFO [auth] {m} token validated for session s-{rid}",
  "INFO [worker] {m} job refund-{rid} dequeued (lag {ms}ms)",
  "INFO [metrics] {m} flushed 120 datapoints in {ms}ms",
  "INFO [gc] {m} minor collection freed {ms}KB",
  "DEBUG [http] {m} request headers parsed for req-{rid}",
  "INFO [pool] {m} connection checked out (active={act}/20)",
];

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

/** Timestamp within the incident window, ~14:00Z + offset. */
export function ts(secondsOffset: number): string {
  const total = Math.trunc(14 * 60 * 60 + secondsOffset);
  const h = Math.floor(total / 3600);
  const rem = total % 3600;
  const ms = Math.trunc((secondsOffset % 1) * 1000);
  return `2026-07-08T${pad(h)}:${pad(Math.floor(rem / 60))}:${pad(rem % 60)}.${pad(ms, 3)}Z`;
}

/**
 * ~900 lines of app logs with the incident token buried ~65% through.
 *
 * Sized so the RETRIEVED ORIGINAL fits the model's context: at ~0.42 tokens/char these logs are
 * ~31k tokens each, so even two retrieved originals in one run stay under the SDK's compression
 * threshold (0.92 × 96k).
 */
export function generateLogs(
  service = "checkout-api",
  lines = 900,
  seed = `logs:${service}`,
): string {
  const token = INCIDENT_TOKENS[service as keyof typeof INCIDENT_TOKENS];
  const rng = seededRng(seed);
  const needleAt = Math.trunc(lines * 0.65);
  const errorClusterAt = Math.trunc(lines * 0.6);
  const out = [`=== ${service} application log — window 14:00Z–14:35Z ===`];
  for (let i = 0; i < lines; i++) {
    const t = ts(i * 0.5);
    if (i === needleAt) {
      out.push(
        `${t} INFO [audit] incident reference token recorded: ${token} (assigned by incident-bot, sev2)`,
      );
      continue;
    }
    if (errorClusterAt <= i && i < errorClusterAt + 12) {
      out.push(
        `${t} ERROR [pool] connection pool exhausted: max_size=20 waiters=${100 + i - errorClusterAt} timeout after 5000ms (suspect: refund worker leaking connections)`,
      );
      continue;
    }
    const tpl = rng.choice(NOISE_TEMPLATES);
    const vals: Record<string, string> = {
      m: `req-${rng.randint(10_000, 99_999)}`,
      rid: String(rng.randint(1_000, 9_999)),
      ms: String(rng.randint(2, 480)),
      act: String(rng.randint(1, 20)),
    };
    out.push(`${t} ${tpl.replace(/\{(\w+)\}/g, (_, k: string) => vals[k] as string)}`);
  }
  return out.join("\n");
}

// --- orders (SmartCrusher, lossless) ----------------------------------------

const FAIL_REASONS = [
  "db_pool_timeout",
  "payment_gateway_5xx",
  "inventory_lock_timeout",
  "db_pool_timeout",
  "db_pool_timeout",
];

/** One failed order row (snake_case keys, as the Python dict). */
export interface FailedOrder {
  order_id: string;
  status: string;
  amount_usd: number;
  refund_amount_usd: number;
  failure_reason: string;
  customer_id: string;
  created_at: string;
  region: string;
  gateway_txn: string;
  payment_method: string;
  items_count: number;
  retry_attempts: number;
}

/**
 * 43 failed orders. One (planted) has a uniquely large refund so the 'largest refund' question is
 * pure extraction, never arithmetic.
 */
export function generateFailedOrders(seed = "orders:failed"): FailedOrder[] {
  const rng = seededRng(seed);
  const orders: FailedOrder[] = [];
  for (let i = 0; i < 43; i++) {
    const amount = round2(rng.uniform(18.0, 940.0));
    orders.push({
      order_id: `ORD-9${100 + i}`,
      status: "failed",
      amount_usd: amount,
      refund_amount_usd: amount,
      failure_reason: rng.choice(FAIL_REASONS),
      customer_id: `C-${rng.randint(10_000, 99_999)}`,
      created_at: ts(rng.uniform(0, 2100)),
      region: rng.choice(["us-east", "us-west", "eu-central"]),
      gateway_txn: `txn_${rng.hex64()}`,
      payment_method: rng.choice(["card", "wallet", "bank_transfer"]),
      items_count: rng.randint(1, 8),
      retry_attempts: rng.randint(0, 3),
    });
  }
  // the planted maximum: larger than the 18–940 range can produce
  const planted = orders[17] as FailedOrder;
  planted.amount_usd = 2499.0;
  planted.refund_amount_usd = 2499.0;
  return orders;
}

// --- runbooks (SearchCompressor) --------------------------------------------

const RUNBOOK_TOPICS: ReadonlyArray<readonly [string, string, string]> = [
  ["RB-101", "High p99 latency on checkout-api", "latency"],
  ["RB-104", "Kafka consumer lag in order-events", "kafka"],
  ["RB-107", "Redis eviction storm under memory pressure", "redis"],
  ["RB-110", "TLS certificate rotation for edge proxies", "tls"],
  ["RB-113", "Stuck deployments: rollback procedure", "deploy"],
  ["RB-118", "Database connection pool exhaustion (checkout-api)", "pool"],
  ["RB-121", "Payment gateway 5xx storm: circuit-breaker playbook", "gateway"],
  ["RB-124", "Disk pressure on log volumes", "disk"],
  ["RB-127", "DNS resolution failures inside the mesh", "dns"],
  ["RB-130", "Rate-limiter misconfiguration triage", "ratelimit"],
  ["RB-133", "Slow queries after index bloat", "index"],
  ["RB-136", "S3 upload failures in receipt renderer", "s3"],
  ["RB-139", "Feature-flag rollout gone wrong", "flags"],
  ["RB-142", "OOMKilled pods in the checkout namespace", "oom"],
  ["RB-145", "Clock skew breaking token validation", "clock"],
  ["RB-148", "Webhook retry storms from partners", "webhook"],
  ["RB-151", "Split-brain in the session store", "session"],
  ["RB-154", "CDN cache poisoning response", "cdn"],
  ["RB-157", "Schema migration locked the orders table", "migration"],
  ["RB-160", "Elevated 401s after IdP maintenance", "idp"],
];

export const ANSWER_RUNBOOK_ID = "RB-118";

/** One runbook search hit. */
export interface RunbookResult {
  id: string;
  title: string;
  url: string;
  score: number;
  snippet: string;
  body_excerpt: string;
}

/**
 * 20 search results, vector-search shaped. RB-118 is the right answer for pool-exhaustion queries;
 * its snippet carries the distinctive remediation.
 */
export function generateRunbookResults(_query: string, seed = "runbooks"): RunbookResult[] {
  const rng = seededRng(seed);
  const results: RunbookResult[] = [];
  for (const [rid, title, tag] of RUNBOOK_TOPICS) {
    let snippet: string;
    let score: number;
    if (rid === ANSWER_RUNBOOK_ID) {
      snippet =
        "Symptoms: waiters piling up on the connection pool, 5000ms checkout timeouts, ERROR [pool] connection pool exhausted. Remediation: (1) raise pool_max_size in service.yaml, (2) restart the refund worker (known connection leak), (3) enable connection reaping, (4) verify with pool_active gauge.";
      score = 0.94;
    } else {
      const steps: string[] = [];
      for (let n = 1; n < 9; n++) {
        const verb = rng.choice(["check", "restart", "scale", "verify"]);
        const thing = rng.choice(["dashboard", "service", "config", "alert"]);
        const signal = rng.choice(["gauge", "error rate", "p99", "queue depth"]);
        steps.push(
          `Step ${n}: ${verb} the ${tag} ${thing}, then confirm the ${tag} ${signal} returns to baseline within ${rng.randint(2, 15)} minutes before proceeding.`,
        );
      }
      snippet = `Covers ${tag} incidents: symptoms, detection queries, paging policy, and step-by-step remediation. Last reviewed 2026-Q2. ${steps.join(" ")}`;
      score = round2(rng.uniform(0.35, 0.82));
    }
    // body_excerpt bulks each hit to realistic RAG-chunk size: without it the whole result set
    // stays under the sidecar's compression floor and the search path is never exercised.
    const body: string[] = [];
    for (let k = 0; k < 18; k++) {
      const a = rng.choice(["Ensure", "Confirm", "Record", "Escalate if"]);
      const b = rng.choice([
        "runbook step",
        "alert threshold",
        "oncall handoff",
        "rollback window",
      ]);
      const c = rng.choice([
        "is acknowledged",
        "has an owner",
        "is linked in the incident channel",
        "matches the SLO doc",
      ]);
      body.push(`${a} the ${tag} ${b} ${c}.`);
    }
    results.push({
      id: rid,
      title,
      url: `https://runbooks.internal/${rid.toLowerCase()}`,
      score,
      snippet,
      body_excerpt: body.join(" "),
    });
  }
  return results.sort((x, y) => y.score - x.score);
}

/**
 * Search results in grep `file:line:content` format, deliberately: Headroom's SEARCH detection is
 * strictly grep-shaped (`^[^\s:]+:\d+:`, ≥30% of lines). Text-heavy JSON arrays pass through
 * 0%-compressed, and freeform text falls to the Kompress path. If you want RAG/search payloads
 * compressed by Headroom, serve them grep-style.
 */
export function formatRunbookResults(query: string, seed?: string): string {
  const out = [`query: ${pyReprStr(query)} — 20 runbooks matched (grep format: path:line:text)`];
  for (const r of generateRunbookResults(query, seed)) {
    const path = `runbooks/${r.id.toLowerCase()}.md`;
    out.push(`${path}:1:# ${r.id}: ${r.title} (relevance ${r.score.toFixed(2)})`);
    [r.url, r.snippet, r.body_excerpt].forEach((chunk, i) => {
      out.push(`${path}:${i + 2}:${chunk}`);
    });
  }
  return out.join("\n");
}

// --- service.yaml (the `read` exclusion) -------------------------------------

export const SERVICE_YAML = `# checkout-api service configuration (rendered)
service:
  name: checkout-api
  version: 3.14.2
  environment: production
http:
  port: 8443
  read_timeout_ms: 5000
  write_timeout_ms: 5000
  max_body_kb: 512
database:
  driver: postgres
  host: orders-db.internal
  port: 5432
  pool_max_size: 20
  pool_min_idle: 4
  pool_acquire_timeout_ms: 5000
  statement_timeout_ms: 8000
cache:
  backend: redis
  host: cache.internal
  ttl_seconds: 300
workers:
  refund_worker_concurrency: 7
  refund_worker_batch: 25
  reconciliation_cron: "*/15 * * * *"
observability:
  tracing: enabled
  sample_rate: 0.2
  metrics_port: 9102
flags:
  new_pricing_engine: false
  async_receipts: true
`;

// --- postmortem prose (Kompress candidate, scenario 9) -----------------------

// The sidecar's log detector matches ERROR/FAIL/WARN/INFO anywhere in a line, needing only 10% of
// lines, so the sentences avoid those words and generatePostmortem() wraps lines at ~90 chars so
// the one deliberate "failed" (the impact fact) stays under the ratio.
const PM_SENTENCES = [
  "The on-call engineer was paged after the checkout reliability budget began burning at roughly {n} times the normal rate.",
  "Dashboards showed the connection pool for the orders database pinned at its configured maximum while waiter counts climbed steadily.",
  "Initial triage focused on the payment gateway, which had shown intermittent 5xx responses earlier in the week, but gateway health was quickly ruled out.",
  "A rolling restart of the API tier produced a brief recovery followed by an identical regression within {n} minutes, which pointed away from transient state.",
  "Reviewing recent deploys surfaced a refund-worker change that had shipped {n} hours before the incident window opened.",
  "The refund worker acquired database connections inside a retry loop and, on one specific code path, returned from the function without releasing them.",
  "Each retry burst therefore leaked a small number of connections, and under the afternoon traffic peak the leak outpaced the pool's idle reclamation.",
  "Mitigation consisted of scaling the worker to zero, which released its held connections and restored checkout success rates within {n} minutes.",
  "A follow-up change added a context-managed acquisition pattern so that every code path releases its connection deterministically.",
  "Alerting gaps were also identified: pool saturation had no dedicated alert and was only visible as a secondary symptom of elevated checkout latency.",
  "The incident review agreed to add a pool_waiters alert with a {n}-minute burn window and to include pool gauges on the primary service dashboard.",
  "Load testing in staging had not exercised the problematic retry path because the injected fault profile never triggered the specific gateway timeout involved.",
  "Customer support saw a corresponding spike in contacts about checkouts that did not go through, concentrated in the {r} region where the traffic peak was strongest.",
  "The team also confirmed that no orders were double-charged, since the payment capture step is idempotent and keyed on the order identifier.",
  "Longer term, the service owners committed to connection-reaping in the pool configuration and a lint rule for unmanaged acquisitions.",
];

/** Greedy word wrap at `width` columns (`textwrap.fill` for single-spaced prose). */
export function wrap(text: string, width = 90): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

/** ~6,000 words of prose about incident INC-2417; the impact figure is scenario 9's target. */
export function generatePostmortem(seed = "postmortem"): string {
  const rng = seededRng(seed);
  const sections = [
    "# Postmortem INC-2417 — checkout-api connection pool exhaustion",
    "",
    "## Impact",
    wrap(
      `Over a twenty-six minute window on the afternoon of the incident, a total of ${POSTMORTEM_IMPACT_FACT} with the db_pool_timeout signature, corresponding to an estimated three hundred ten thousand dollars in delayed (not lost) order volume. There was no data loss and no double-charging. Incident reference token: ${INCIDENT_TOKENS["checkout-api"]}.`,
    ),
    "",
    "## Narrative",
  ];
  let words = 0;
  let para: string[] = [];
  while (words < 6000) {
    const n = String(rng.randint(3, 40));
    const r = rng.choice(["us-east", "us-west", "eu-central"]);
    const s = rng.choice(PM_SENTENCES).replace("{n}", n).replace("{r}", r);
    para.push(s);
    words += s.split(/\s+/).length;
    if (para.length >= rng.randint(4, 7)) {
      sections.push(wrap(para.join(" ")), "");
      para = [];
    }
  }
  if (para.length) sections.push(wrap(para.join(" ")));
  return sections.join("\n");
}

// --- ground truth (asserted by scripts/e2e.live.ts) ---------------------------

/** Count and largest refund of a failed-orders list (`_orders_ground_truth`). */
export function ordersGroundTruth(orders: readonly FailedOrder[] = generateFailedOrders()): {
  failed_count: number;
  largest_refund_order: string;
  largest_refund_amount: string;
} {
  // max() keeps the first of equal maxima, like Python's max(key=...).
  const largest = orders.reduce((a, b) => (b.refund_amount_usd > a.refund_amount_usd ? b : a));
  return {
    failed_count: orders.length,
    largest_refund_order: largest.order_id,
    largest_refund_amount: largest.refund_amount_usd.toFixed(2),
  };
}

export const GROUND_TRUTH = {
  orders: ordersGroundTruth(),
  tokens: { ...INCIDENT_TOKENS },
  runbook_id: ANSWER_RUNBOOK_ID,
  config: { pool_max_size: "20", refund_worker_concurrency: "7" },
  postmortem_fact: POSTMORTEM_IMPACT_FACT,
};
