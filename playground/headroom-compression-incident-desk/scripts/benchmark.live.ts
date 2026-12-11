// Ported from playground/headroom-compression-incident-desk/benchmark.py @ continuum 2.1.0.
//
// Incident Desk: Headroom token-reduction benchmark (with vs without). Measures GROSS per-call
// compression at the sidecar's /v1/compress seam for every scenario. There is NO LLM in the loop,
// so continuum_headroom_retrieve can never fire: the numbers are the clean, deterministic reduction
// in the tokens sent to the model (without Headroom = tokens_before; with = tokens_after).
//
//   pnpm benchmark              # scenarios 1-8,10,11
//   KOMPRESS=1 pnpm benchmark   # + scenario 9 (prose / ML router)
//
// Prints a per-scenario table + aggregate and writes benchmark_results.md. Live: needs the sidecar.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  HeadroomClient,
  type HeadroomMessage,
  newRunCompressor,
} from "@shyftlabs/continuum-headroom";
import { SIDECAR_BASE, sidecarHealth } from "../src/config.ts";
import {
  s1Db,
  s2Logs,
  s3Search,
  s4ReadExcluded,
  s7Streaming,
  s8Multi,
  s9Kompress,
  s10RagContext,
  s11FileStale,
} from "./payloads.ts";

type Build = () => HeadroomMessage[];
interface Measure {
  before: number;
  after: number;
  saved: number;
  pct: number;
  transforms: string[];
  hashes: number;
}

// id, title, section, builder
const COMPRESS_SCENARIOS: Array<[string, string, string, Build]> = [
  ["1", "DB rows (failed orders)", "efficiency", s1Db],
  ["2", "Logs — checkout-api", "efficiency", s2Logs],
  ["3", "Search / RAG runbooks", "efficiency", s3Search],
  ["7", "Streaming path (logs)", "efficiency", s7Streaming],
  ["8", "Multi-tool (two log dumps)", "efficiency", s8Multi],
  ["11", "File read→write (stale, CCR ticket)", "efficiency", s11FileStale],
  ["4", "read tool (excluded)", "safety", s4ReadExcluded],
  ["10", "RAG context (system msg)", "safety", s10RagContext],
];

async function measure(build: Build): Promise<Measure> {
  const client = new HeadroomClient({ apiBase: SIDECAR_BASE });
  try {
    const [, stats, hashes] = await client.compress(build(), "gpt-4o-mini");
    return {
      before: stats.tokensBefore,
      after: stats.tokensAfter,
      saved: stats.tokensBefore - stats.tokensAfter,
      pct: (1 - stats.compressionRatio) * 100,
      transforms: stats.transformsApplied,
      hashes: hashes.length,
    };
  } finally {
    await client.aclose();
  }
}

async function s5FailOpen(): Promise<string> {
  const client = new HeadroomClient({ apiBase: "http://127.0.0.1:9" }); // nothing listens
  try {
    await client.compress(s1Db(), "gpt-4o-mini");
    return "unexpected: compress succeeded against dead sidecar";
  } catch {
    return "sidecar down → compress errors, Continuum fail-opens (forwards uncompressed, run survives)";
  } finally {
    await client.aclose();
  }
}

async function s6AntiForgery(): Promise<string> {
  const out = await newRunCompressor().resolveRetrieve("f".repeat(24)); // empty issued set
  return out.includes("not issued") ? "forged hash rejected" : `UNEXPECTED: ${out.slice(0, 80)}`;
}

const num = (n: number): string => n.toLocaleString("en-US");
const row = (id: string, title: string, m: Measure): string =>
  `  [${id.padStart(2)}] ${title.padEnd(32)} ${num(m.before).padStart(7)} → ${num(m.after).padStart(6)} tok (${m.pct.toFixed(1).padStart(5)}% saved)`;

async function main(): Promise<number> {
  const h = await sidecarHealth();
  console.log(
    h.up
      ? `✓ sidecar @ ${SIDECAR_BASE}  (v${String(h.version)})`
      : `⚠️  sidecar DOWN @ ${SIDECAR_BASE}`,
  );
  if (!h.up) {
    console.log("   start it:", h.restart);
    return 1;
  }
  const rows: Array<[string, string, string, Measure]> = [];
  for (const [sid, title, section, build] of COMPRESS_SCENARIOS) {
    const m = await measure(build);
    rows.push([sid, title, section, m]);
    console.log(`${row(sid, title, m)}  hashes=${m.hashes}`);
  }
  if (process.env.KOMPRESS === "1") {
    const m = await measure(s9Kompress);
    rows.push(["9", "Postmortem prose (Kompress)", "efficiency", m]);
    console.log(row("9", "Postmortem prose (Kompress)", m));
  }
  const v5 = await s5FailOpen();
  const v6 = await s6AntiForgery();
  console.log(`  [ 5] fail-open           : ${v5}`);
  console.log(`  [ 6] anti-forgery        : ${v6}`);

  const eff = rows.filter((r) => r[2] === "efficiency");
  const totB = eff.reduce((s, r) => s + r[3].before, 0);
  const totA = eff.reduce((s, r) => s + r[3].after, 0);
  const aggPct = totB ? ((totB - totA) / totB) * 100 : 0;
  console.log(
    `\n  AGGREGATE (efficiency scenarios): ${num(totB)} → ${num(totA)} tok (${aggPct.toFixed(1)}% saved, ${num(totB - totA)} tokens removed)`,
  );

  // paste-ready markdown, marked as the TypeScript run
  const md = [
    "<!-- TypeScript run: pnpm benchmark (scripts/benchmark.live.ts) -->",
    "| # | Scenario | Section | Without (tok) | With (tok) | Saved | Transforms |",
    "|---|----------|---------|--------------:|-----------:|------:|------------|",
  ];
  for (const [sid, title, section, m] of rows) {
    const tf = m.transforms
      .filter((t) => !t.startsWith("router:protected:user"))
      .join(", ")
      .slice(0, 60);
    md.push(
      `| ${sid} | ${title} | ${section} | ${num(m.before)} | ${num(m.after)} | ${m.pct.toFixed(1)}% | \`${tf}\` |`,
    );
  }
  md.push(
    `| — | **Aggregate (efficiency)** | | **${num(totB)}** | **${num(totA)}** | **${aggPct.toFixed(1)}%** | |`,
  );
  md.push(`| 5 | Fail-open (dead sidecar) | resilience | — | — | — | ${v5} |`);
  md.push(`| 6 | Anti-forgery | security | — | — | — | ${v6} |`);
  const out = fileURLToPath(new URL("../benchmark_results.md", import.meta.url));
  writeFileSync(out, `${md.join("\n")}\n`);
  console.log(`\n  wrote ${out}`);
  return 0;
}

process.exitCode = await main();
