// Ported from playground/headroom-compression-incident-desk/e2e_test.py @ continuum 2.1.0.
//
// Incident Desk: headless end-to-end proof of the Headroom integration. Spawns the MCP tool server
// itself, runs every scenario against the REAL sidecar (:8787) and a REAL LLM (gpt-4o-mini), and
// hard-asserts on ground truth from data.ts. Live (needs OPENAI_API_KEY and the sidecar):
//
//   pnpm e2e              # scenarios 1–8, 10, 11
//   KOMPRESS=1 pnpm e2e   # + scenario 9 (Kompress characterization)
//
// Scenario map (what each one PROVES):
//   1 DB rows      SmartCrusher lossless: correct answer FROM the compressed view
//   2 Logs + CCR   lossy crush → model calls continuum_headroom_retrieve → needle answered
//   3 Search/RAG   SearchCompressor: right runbook cited from compressed results
//   4 `read` tool  Headroom's exclusion list: payload passes through untouched
//   5 Fail-open    dead sidecar → run still succeeds, zero compression
//   6 Anti-forgery fabricated hash rejected without contacting the sidecar
//   7 Streaming    scenario-2 shape through runStream (runner interception path)
//   8 Multi-tool   two crushed payloads in one run, both needles recovered
//   9 Kompress     (opt-in) prose passes through cold, compresses once warm
//  10 RAG context  the bytes scenario 3 crushes pass through UNCOMPRESSED via ragContext
//  11 File read    a read made STALE by a later write is replaced by marker + CCR hash
//                  (deterministic: a crafted read→write list straight to /v1/compress)
import "../src/register.ts";
import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { HeadroomClient } from "@shyftlabs/continuum-headroom";
import { IncidentAgent } from "../src/agent.ts";
import { SIDECAR_BASE, sidecarHealth } from "../src/config.ts";
import { formatRunbookResults, GROUND_TRUTH, SERVICE_YAML } from "../src/data.ts";
import {
  norm,
  RESULTS,
  record,
  s1DbLossless,
  s2LogsCcr,
  s3Search,
  s4ReadExcluded,
  s5FailOpen,
  s6AntiForgery,
  s7Streaming,
  s8MultiPayload,
  showBox,
  skip,
} from "./e2e-scenarios.ts";
import { s11FileStale } from "./payloads.ts";

type Dict = Record<string, unknown>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Warm Kompress shows up as `router:text:<ratio>` with a compressive ratio (the label is NOT
 * 'kompress'). A cold model is a pure passthrough and emits NO router entry for the block.
 */
function kompressFired(transforms: string[]): boolean {
  for (const t of transforms) {
    if (t.startsWith("router:text:")) {
      const ratio = Number(t.slice(t.lastIndexOf(":") + 1));
      return Number.isNaN(ratio) || ratio < 0.95;
    }
  }
  return false;
}

async function s9Kompress(agent: IncidentAgent): Promise<void> {
  if (process.env.KOMPRESS !== "1")
    return skip("9 Kompress", "opt-in only — rerun with KOMPRESS=1");
  const question =
    "Fetch the postmortem for INC-2417 and state the exact total number of checkout attempts that failed.";
  let first: string[] | null = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const r = await agent.chat(question);
    const transforms = ((r.headroom.last_call as Dict | null)?.transforms ?? []) as string[];
    first ??= transforms;
    if (kompressFired(transforms)) {
      console.log(`    warm after ${attempt + 1} attempt(s): ${showBox(r.headroom)}`);
      console.log(`    answer: ${r.response.slice(0, 200)}`);
      record("9 Kompress: prose routed to ML once warm", true, JSON.stringify(transforms));
      record("9 Kompress: impact figure still answered", norm(r.response).includes("4127"));
      if (attempt > 0 && !kompressFired(first))
        record("9 Kompress: cold start passed through (warm-gate)", true, JSON.stringify(first));
      return;
    }
    console.log(
      `    attempt ${attempt + 1}: not routed yet (transforms=${JSON.stringify(transforms)}); warming…`,
    );
    await sleep(10_000);
  }
  skip(
    "9 Kompress",
    `never routed after 10 attempts (first transforms=${JSON.stringify(first)}) — ML extra not installed on this sidecar, or model failed to load`,
  );
}

/** The ragContext system message the SDK injects at position 7. */
const ragBlock = (msgs: unknown): Dict | undefined =>
  ((msgs ?? []) as Dict[]).find(
    (m) => m.role === "system" && String(m.content ?? "").includes("PROVIDED CONTEXT"),
  );

async function s10RagContextProtected(agent: IncidentAgent): Promise<void> {
  // Identical generator to search_runbooks (scenario 3); here it rides in ragContext instead.
  const payload = formatRunbookResults("database connection pool exhaustion");
  const r = await agent.chatWithRagContext(
    "Using ONLY the provided context, which runbook covers database connection pool exhaustion? Give its ID.",
    payload,
  );
  const transforms = ((r.headroom.last_call as Dict | null)?.transforms ?? []) as string[];
  const rb = ragBlock(r.headroom.messages_before);
  const ra = ragBlock(r.headroom.messages_after);
  console.log(`    transforms: ${JSON.stringify(transforms)}`);
  console.log(
    `    rag block: before=${rb?.content_len} after=${ra?.content_len} chars  (tools_called=${JSON.stringify(r.tools_called)})`,
  );
  console.log(`    answer: ${r.response.slice(0, 200)}`);
  record("10 rag_context: payload injected at position 7 (system msg)", rb !== undefined);
  // The discriminator: same bytes in and out => Headroom did NOT compress it.
  const protectedOk = rb !== undefined && ra !== undefined && rb.content === ra.content;
  record(
    "10 rag_context: system-message payload passed through UNCOMPRESSED",
    protectedOk,
    protectedOk ? "before/after bytes identical" : "block was altered — unexpected",
  );
  record(
    "10 rag_context: router marked it protected:system",
    transforms.some((t) => t.includes("protected:system")),
    `transforms=${JSON.stringify(transforms)}`,
  );
  record(
    "10 rag_context: answered the right runbook from provided context",
    r.response.includes(GROUND_TRUTH.runbook_id),
    `expect ${GROUND_TRUTH.runbook_id}`,
  );
}

/** File-read lifecycle: a Read made STALE by a later Write is compressed. No LLM in the loop. */
async function s11FileReadStale(_agent: IncidentAgent): Promise<void> {
  if (!(await sidecarHealth()).up)
    return skip("11 file-read STALE", "sidecar down — lifecycle needs the real /v1/compress");
  const client = new HeadroomClient({ apiBase: SIDECAR_BASE });
  let result: Awaited<ReturnType<HeadroomClient["compress"]>>;
  try {
    result = await client.compress(s11FileStale(), "gpt-4o-mini");
  } finally {
    await client.aclose();
  }
  const [compressed, stats, hashes] = result;
  const transforms = stats.transformsApplied;
  const readMsg = compressed.find((m) => m.tool_call_id === "call_read");
  const content = String(readMsg?.content ?? "");
  console.log(`    transforms: ${JSON.stringify(transforms)}`);
  console.log(`    read result: ${SERVICE_YAML.length} chars → ${content.length} chars`);
  console.log(`    marker: ${content.slice(0, 140)}`);
  record(
    "11 file-read STALE: read classified stale by later write",
    transforms.some((t) => t.includes("read_lifecycle:stale")),
    `transforms=${JSON.stringify(transforms)}`,
  );
  record(
    "11 file-read STALE: stale read replaced by a shorter marker",
    content.length < SERVICE_YAML.length,
    `${SERVICE_YAML.length} → ${content.length} chars`,
  );
  record(
    "11 file-read STALE: marker carries a CCR retrieve hash",
    content.includes("Retrieve original: hash=") && hashes.length >= 1,
    `hashes=${JSON.stringify(hashes)}`,
  );
}

async function startMcpServer(): Promise<ChildProcess> {
  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const proc = spawn(process.execPath, [server], { stdio: "ignore" });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const up = await new Promise<boolean>((resolve) => {
      const s = connect(8921, "127.0.0.1", () => resolve(s.end() !== null)).on("error", () =>
        resolve(false),
      );
    });
    if (up) return proc;
    await sleep(300);
  }
  proc.kill();
  throw new Error("MCP server on :8921 did not come up");
}

async function main(): Promise<number> {
  const health = await sidecarHealth();
  if (!health.up) {
    console.log(`⚠️  Headroom sidecar is DOWN (${health.error}).`);
    console.log(`    Restart it: ${health.restart}`);
    console.log("    Continuing — everything will run fail-open, but only scenario 5/6 can pass.");
  } else console.log(`✓ Sidecar healthy (v${String(health.version)})`);

  const server = await startMcpServer();
  console.log("✓ MCP tool server up on :8921");
  const agent = new IncidentAgent();
  try {
    await agent.initialize();
    const scenarios: Array<(a: IncidentAgent) => Promise<void>> = [
      s1DbLossless,
      s2LogsCcr,
      s3Search,
      s4ReadExcluded,
      s5FailOpen,
      s6AntiForgery,
      s7Streaming,
      s8MultiPayload,
      s9Kompress,
      s10RagContextProtected,
      s11FileReadStale,
    ];
    for (const scenario of scenarios) {
      console.log(`\n▶ ${scenario.name}`);
      try {
        await scenario(agent);
      } catch (e) {
        record(
          scenario.name,
          false,
          `raised ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`,
        );
      }
    }
  } finally {
    await agent.close();
    server.kill();
  }

  console.log(`\n${"=".repeat(72)}`);
  const count = (s: string) => RESULTS.filter((r) => r[0] === s).length;
  for (const [status, name, detail] of RESULTS) {
    const mark = { PASS: "✅", FAIL: "❌", SKIP: "⏭️ " }[status];
    console.log(`${mark} ${name}${status !== "PASS" && detail ? ` — ${detail}` : ""}`);
  }
  console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped`);
  return count("FAIL") ? 1 : 0;
}

// Exit explicitly: the shared Redis session socket stays open after shutdown (SHARED_SERVICES_ENABLED)
// and would keep Node's event loop alive, where Python's asyncio.run returns and the interpreter exits.
process.exit(await main());
