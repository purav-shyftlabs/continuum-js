// Ported from the scenario functions of playground/headroom-compression-incident-desk/e2e_test.py
// @ continuum 2.1.0 (scenarios 1–8). scripts/e2e.live.ts runs them, then 9–11.
import type { IncidentAgent } from "../src/agent.ts";
import { GROUND_TRUTH } from "../src/data.ts";

type Dict = Record<string, unknown>;
export type Status = "PASS" | "FAIL" | "SKIP";
export const RESULTS: Array<[Status, string, string]> = []; // (status, name, detail)

export function record(name: string, ok: boolean, detail = ""): void {
  const status: Status = ok ? "PASS" : "FAIL";
  RESULTS.push([status, name, detail]);
  console.log(`  [${status}] ${name}${detail ? ` — ${detail}` : ""}`);
}

export function skip(name: string, why: string): void {
  RESULTS.push(["SKIP", name, why]);
  console.log(`  [SKIP] ${name} — ${why}`);
}

export const norm = (s: string): string => (s || "").replace(/[,$]/g, "");

export function showBox(box: Dict): string {
  const lc = box.last_call as Dict | null | undefined;
  const core = lc
    ? `${lc.tokens_before}→${lc.tokens_after} tok (${lc.pct_saved}% saved)`
    : "no compression stats (fail-open?)";
  const d = (box.sidecar_delta ?? {}) as Dict;
  return `${core}; run removed ${d.tokens_removed ?? 0} tok over ${d.llm_calls_compressed ?? 0} calls`;
}

const lastCall = (box: Dict): Dict => (box.last_call ?? {}) as Dict;
const transformsOf = (box: Dict): string[] => (lastCall(box).transforms ?? []) as string[];

export async function s1DbLossless(agent: IncidentAgent): Promise<void> {
  const gt = GROUND_TRUTH.orders;
  const r = await agent.chat(
    "Query the orders database for failed orders. How many orders failed, and which single order has the largest refund? Give its order id and the exact refund amount.",
  );
  const ans = norm(r.response);
  console.log(`    headroom: ${showBox(r.headroom)}`);
  console.log(`    answer: ${r.response.slice(0, 200)}`);
  const pct = (lastCall(r.headroom).pct_saved as number | undefined) ?? 0;
  record(
    "1 DB SmartCrusher: correct count from compressed view",
    ans.includes(String(gt.failed_count)),
    `expect ${gt.failed_count}`,
  );
  record(
    "1 DB SmartCrusher: correct max-refund extraction",
    ans.includes(gt.largest_refund_order) && ans.includes("2499"),
    `expect ${gt.largest_refund_order} / 2499.00`,
  );
  // % is of the WHOLE message list, so the bar is proportional to the payload's share.
  record("1 DB SmartCrusher: ≥15% saved on the tool-result call", pct >= 15, `got ${pct}%`);
}

export async function s2LogsCcr(agent: IncidentAgent): Promise<void> {
  const token = GROUND_TRUTH.tokens["checkout-api"];
  const r = await agent.chat(
    "Fetch the checkout-api logs and tell me the exact incident reference token recorded in the audit trail.",
  );
  const hashes = (r.headroom.new_hashes ?? []) as string[];
  console.log(`    headroom: ${showBox(r.headroom)}`);
  console.log(`    retrieves: ${JSON.stringify(r.retrieve_calls)}  new_hashes: ${hashes.length}`);
  console.log(`    answer: ${r.response.slice(0, 200)}`);
  record("2 CCR: sidecar issued retrieve marker(s)", hashes.length >= 1);
  record("2 CCR: model called continuum_headroom_retrieve", r.retrieve_calls.length >= 1);
  record(
    "2 CCR: retrieve returned the full original (>50k chars)",
    r.retrieve_calls.some((rc) => rc.chars > 50_000),
    JSON.stringify(r.retrieve_calls.map((rc) => rc.chars)),
  );
  record(
    "2 CCR: needle answered (anti-doom-loop held)",
    r.response.includes(token),
    `expect ${token}`,
  );
}

export async function s3Search(agent: IncidentAgent): Promise<void> {
  const r = await agent.chat(
    "Search the runbooks for guidance on database connection pool exhaustion. Which runbook applies? Give its ID.",
  );
  const pct = (lastCall(r.headroom).pct_saved as number | undefined) ?? 0;
  console.log(`    headroom: ${showBox(r.headroom)}`);
  console.log(`    transforms: ${JSON.stringify(transformsOf(r.headroom))}`);
  console.log(`    answer: ${r.response.slice(0, 200)}`);
  record(
    "3 Search: right runbook from compressed results",
    r.response.includes(GROUND_TRUTH.runbook_id),
  );
  record(
    "3 Search: results actually compressed",
    pct > 0,
    `got ${pct}% — payload too small for the floor?`,
  );
}

export async function s4ReadExcluded(agent: IncidentAgent): Promise<void> {
  const r = await agent.chat(
    "Use the read tool to read service.yaml, then report the exact values of database.pool_max_size and workers.refund_worker_concurrency.",
  );
  const transforms = transformsOf(r.headroom);
  console.log(`    transforms: ${JSON.stringify(transforms)}`);
  console.log(`    answer: ${r.response.slice(0, 200)}`);
  const ans = norm(r.response);
  record(
    "4 read-exclusion: config values reported correctly",
    ans.includes("20") && ans.includes("7"),
  );
  record(
    "4 read-exclusion: router marked the payload excluded",
    transforms.some((t) => t.includes("exclude")),
    `transforms=${JSON.stringify(transforms)}`,
  );
}

export async function s5FailOpen(agent: IncidentAgent): Promise<void> {
  agent.pointSidecar("http://127.0.0.1:9"); // nothing listens here
  try {
    const r = await agent.chat(
      "Query the orders database for failed orders and report just the count.",
    );
    console.log(`    answer: ${r.response.slice(0, 160)}`);
    record(
      "5 fail-open: run succeeded with sidecar dead",
      norm(r.response).includes(String(GROUND_TRUTH.orders.failed_count)),
    );
    record("5 fail-open: nothing compressed", r.headroom.last_call == null);
  } finally {
    agent.pointSidecar(null);
  }
}

export async function s6AntiForgery(agent: IncidentAgent): Promise<void> {
  const result = await agent.forgeRetrieve("f".repeat(24));
  console.log(`    result: ${result.slice(0, 160)}`);
  record("6 anti-forgery: fabricated hash rejected", result.includes("not issued"));
}

export async function s7Streaming(agent: IncidentAgent): Promise<void> {
  const token = GROUND_TRUTH.tokens["payments-svc"];
  const events: string[] = [];
  let done: Dict = {};
  for await (const ev of agent.chatStream(
    "Fetch the payments-svc logs and tell me the exact incident reference token recorded in the audit trail.",
  )) {
    events.push(String(ev.type));
    if (ev.type === "done") done = ev;
  }
  const response = String(done.response ?? "");
  console.log(`    events: ${events.length} (${[...new Set(events)].sort().join(", ")})`);
  console.log(`    headroom: ${showBox((done.headroom ?? {}) as Dict)}`);
  console.log(`    answer: ${response.slice(0, 200)}`);
  record(
    "7 streaming: live events emitted",
    events.includes("token") || events.includes("message"),
  );
  record(
    "7 streaming: needle answered via runner interception",
    response.includes(token),
    `expect ${token}`,
  );
}

export async function s8MultiPayload(agent: IncidentAgent): Promise<void> {
  const t1 = GROUND_TRUTH.tokens["checkout-api"];
  const t2 = GROUND_TRUTH.tokens["payments-svc"];
  const r = await agent.chat(
    "Fetch the logs for BOTH checkout-api and payments-svc. Then report the exact incident reference token recorded in each service's audit trail.",
  );
  console.log(`    headroom: ${showBox(r.headroom)}`);
  console.log(`    retrieves: ${JSON.stringify(r.retrieve_calls)}`);
  console.log(`    answer: ${r.response.slice(0, 300)}`);
  record("8 multi-payload: retrieve used", r.retrieve_calls.length >= 1);
  record("8 multi-payload: checkout-api needle", r.response.includes(t1), `expect ${t1}`);
  record("8 multi-payload: payments-svc needle", r.response.includes(t2), `expect ${t2}`);
}
