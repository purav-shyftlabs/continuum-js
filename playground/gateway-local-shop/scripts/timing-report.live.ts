// Ported from playground/gateway-local-shop/timing_report.py: roll the per-call timing log up into
// per-user-question totals. The probe (@shyftlabs/continuum-llm-openai timing-probe) writes one JSON line per
// LLM HTTP call with the same keys as Python's, so this reads either runtime's log.
//
//   CONTINUUM_TIMING_LOG=1 pnpm web          # collect
//   node scripts/timing-report.live.ts       # report
//
// Reads the path given as the first argument, else CONTINUUM_TIMING_LOG_PATH, else
// continuum-timing.jsonl in the working directory. Phases are not hardcoded: whatever numeric keys
// the gateway sent are summed, so a new gateway phase shows up without editing this file.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pyFixed, pyRepr, pyRound } from "@shyftlabs/continuum-core";

export const DEFAULT_PATH = "continuum-timing.jsonl";

// The gateway's phases are not a flat partition of the request. AGGREGATE spans cover the whole
// request (reported, never summed); NESTED ones are a strict subset of another phase (shown
// indented, excluded from the total); everything else is disjoint and adds up.
const AGGREGATE_PHASES = new Set(["gateway_total_ms", "gateway_pre_upstream_ms"]);
const NESTED_PHASES: Record<string, string> = {
  classifier_llm_call_ms: "classifier_ms",
  classifier_extract_ms: "classifier_ms",
};

type Dict = Record<string, unknown>;

/** The phase that contains `key`, or null if it stands alone. */
function parentOf(key: string): string | null {
  if (Object.hasOwn(NESTED_PHASES, key)) return NESTED_PHASES[key] as string;
  // provider_attempt_N_ms are the per-attempt spans upstream_ms sums.
  if (key.startsWith("provider_attempt_") && key.endsWith("_ms")) return "upstream_ms";
  return null;
}

class ReportExit extends Error {}

/** Parsed JSONL records; unparseable lines are skipped. */
export function load(path: string): Dict[] {
  if (!existsSync(path)) {
    throw new ReportExit(`no timing log at ${path}. Run with CONTINUUM_TIMING_LOG=1 first.`);
  }
  const out: Dict[] = [];
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as Dict);
    } catch {
      // skip
    }
  }
  return out;
}

/** Python `statistics.median`. */
function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

const num = (v: unknown): number => (typeof v === "boolean" ? Number(v) : (v as number));
const isNum = (v: unknown): boolean => typeof v === "number" || typeof v === "boolean";
const f = (v: unknown, digits: number, width: number): string =>
  pyFixed(num(v), digits).padStart(width);
const truthy = (v: unknown): boolean => Boolean(v) && !(Array.isArray(v) && v.length === 0);

/** The report text for the log at `path` (Python's stdout). Throws ReportExit like sys.exit. */
export function report(path: string): string {
  const lines: string[] = [];
  const print = (s = ""): void => {
    lines.push(s);
  };
  const records = load(path);

  const turns = new Map<unknown, Dict[]>();
  for (const r of records) {
    const tid = r.turn_id ?? null;
    if (!turns.has(tid)) turns.set(tid, []);
    turns.get(tid)?.push(r);
  }
  const untagged = turns.get(null) ?? [];
  turns.delete(null);
  if (turns.size === 0) {
    throw new ReportExit(
      `${records.length} records, none carrying a turn_id. ` +
        "Calls made outside chat()/chat_stream() are not tagged.",
    );
  }

  print(`\n${records.length} calls across ${turns.size} turns   (${path})`);
  if (untagged.length)
    print(`  (${untagged.length} untagged calls excluded — made outside a turn)`);

  const perTurnClient: number[] = [];
  const perTurnPhase = new Map<string, number[]>();
  const perTurnCalls: number[] = [];

  for (const [tid, calls] of turns) {
    calls.sort((a, b) => num(a.seq || 0) - num(b.seq || 0));
    const meta = (calls.find((c) => truthy(c.turn_meta))?.turn_meta ?? {}) as Dict;
    const clientTotal = calls.reduce((s, c) => s + num(c.client_ms || 0), 0);
    perTurnClient.push(clientTotal);
    perTurnCalls.push(calls.length);

    print(`\n${"=".repeat(78)}`);
    print(`turn ${tid}   ${calls.length} gateway calls   ${pyFixed(clientTotal, 0)} ms total`);
    if (meta.question) print(`  "${meta.question}"   [${meta.agent_model ?? "?"}]`);
    print("-".repeat(78));
    print(
      `  ${"#".padStart(2)}  ${"client_ms".padStart(10)}  ${"gateway".padStart(9)}  ` +
        `${"upstream".padStart(9)}  ${"classifier".padStart(11)}`,
    );

    const totals = new Map<string, number>();
    const skipped: [unknown, Dict][] = [];
    for (const c of calls) {
      const t = (c.timing || {}) as Dict;
      for (const [k, v] of Object.entries(t)) {
        if (isNum(v)) totals.set(k, (totals.get(k) ?? 0) + num(v));
      }
      // A call that ran prompt extraction but produced no classifier_ms was not "cheap": the
      // gateway found no user text and skipped classification. Flag it instead.
      const cls = t.classifier_ms ?? null;
      const req = (c.request || {}) as Dict;
      if (cls === null && "classifier_extract_ms" in t) skipped.push([c.seq ?? null, req]);
      const roles = (req.roles || []) as string[];
      print(
        `  ${String(c.seq ?? "?").padStart(2)}  ${f(c.client_ms || 0, 1, 10)}` +
          `  ${f(t.gateway_total_ms ?? 0, 1, 9)}` +
          `  ${f(t.upstream_ms ?? 0, 1, 9)}` +
          `  ${(cls !== null ? pyFixed(num(cls), 1) : "skipped").padStart(11)}` +
          `   ${roles.join("/") || "?"}`,
      );
    }

    for (const [seq, req] of skipped) {
      const why = req.declared_complexity
        ? `declared complexity=${pyRepr(req.declared_complexity)}`
        : `no user text (last user message: ${req.last_user_chars ?? "?"} chars` +
          `, roles ${pyRepr(req.roles ?? null)})`;
      print(`\n  !! call ${seq === null ? "None" : seq} was NOT classified — ${why}`);
      print("     routed with no complexity signal, and no x-aura-classification header.");
    }

    for (const [k, v] of totals) {
      if (!perTurnPhase.has(k)) perTurnPhase.set(k, []);
      perTurnPhase.get(k)?.push(v);
    }

    const disjoint = [...totals].filter(
      ([k, v]) => !AGGREGATE_PHASES.has(k) && parentOf(k) === null && v >= 0.05,
    );
    const children = new Map<string, [string, number][]>();
    for (const [k, v] of totals) {
      const parent = parentOf(k);
      if (parent && v >= 0.05) {
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent)?.push([k, v]);
      }
    }

    if (disjoint.length) {
      print(`\n  where the ${pyFixed(clientTotal, 0)} ms went (summed across the turn):`);
      for (const [k, v] of [...disjoint].sort((a, b) => b[1] - a[1])) {
        const share = clientTotal ? (v / clientTotal) * 100 : 0;
        const bar = "█".repeat(Math.max(0, Math.min(40, pyRound(share / 2.5))));
        print(`    ${k.padEnd(26)}${f(v, 1, 9)} ms  ${f(share, 1, 5)}%  ${bar}`);
        for (const [ck, cv] of [...(children.get(k) ?? [])].sort((a, b) => b[1] - a[1])) {
          print(`      └ ${ck.padEnd(22)}${f(cv, 1, 9)} ms`);
        }
      }
      const named = disjoint.reduce((s, [, v]) => s + v, 0);
      const rest = clientTotal - named;
      print(
        `    ${"(client-side + untimed)".padEnd(26)}${f(rest, 1, 9)} ms` +
          `  ${f(clientTotal ? (rest / clientTotal) * 100 : 0, 1, 5)}%`,
      );
    }
  }

  if (turns.size > 1) {
    print(`\n${"=".repeat(78)}`);
    print(`ACROSS ${turns.size} TURNS`);
    print("-".repeat(78));
    print(`  ${"".padEnd(26)}${"median".padStart(10)}${"min".padStart(10)}${"max".padStart(10)}`);
    print(
      `  ${"gateway calls per turn".padEnd(26)}${f(median(perTurnCalls), 1, 10)}` +
        `${String(Math.min(...perTurnCalls)).padStart(10)}${String(Math.max(...perTurnCalls)).padStart(10)}`,
    );
    print(
      `  ${"client_ms per turn".padEnd(26)}${f(median(perTurnClient), 1, 10)}` +
        `${f(Math.min(...perTurnClient), 1, 10)}${f(Math.max(...perTurnClient), 1, 10)}`,
    );
    const keys = [...perTurnPhase.keys()].sort(
      (a, b) => median(perTurnPhase.get(b) ?? []) - median(perTurnPhase.get(a) ?? []),
    );
    for (const k of keys) {
      const v = perTurnPhase.get(k) ?? [];
      print(
        `  ${k.padEnd(26)}${f(median(v), 1, 10)}${f(Math.min(...v), 1, 10)}${f(Math.max(...v), 1, 10)}`,
      );
    }
    const medClient = median(perTurnClient);
    const medCls = median(perTurnPhase.get("classifier_ms") ?? [0]);
    if (medClient && medCls) {
      print(
        `\n  classifier as a share of one user question: ${pyFixed((medCls / medClient) * 100, 1)}%`,
      );
    }
  }
  print();
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2] ?? (process.env.CONTINUUM_TIMING_LOG_PATH || DEFAULT_PATH);
  try {
    process.stdout.write(report(path));
  } catch (e) {
    if (!(e instanceof ReportExit)) throw e;
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}
