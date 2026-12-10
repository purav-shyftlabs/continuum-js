// `pnpm parity:check` (spec 08 §3.4): every Python test node maps to a TS test or a written exception.
// Fails on an unmapped Python node, on a pending exception whose owner WP is done in wp-status.yaml,
// and on a TS test file without the "// Ported from" header that ts-only.yaml does not list. Prints a
// per-package table and writes conformance/parity/parity-map.json.
// Run: node scripts/parity/check.ts [--python <python-nodes.json>]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { collectTs, type TsCollection } from "./collect-ts.ts";

export interface ParityException {
  node: string;
  kind: "dropped" | "merged" | "rewritten" | "py-only" | "pending";
  into?: string;
  reason: string;
  owner: string;
}

export interface MapEntry {
  python: string;
  ts: string | null;
  status: string;
}

export interface Row {
  package: string;
  python: number;
  ported: number;
  exceptions: number;
  pending: number;
}

/** `*` matches any text and `?` one character; everything else (pytest's `[`, `]`) is literal. */
export function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\*?]/g, (c) =>
    c === "*" ? ".*" : c === "?" ? "." : `\\${c}`,
  );
  return new RegExp(`^${body}$`);
}

/** Python test area → TS package that owns it (spec 08 §3.1). */
export function packageOf(node: string): string {
  const file = node.split("::")[0] ?? node;
  const app = /^playground\/([^/]+)\//.exec(file)?.[1];
  if (app) return `playground-${app}`;
  if (file.startsWith("tests/unit/agent/trace/")) return "trace";
  const sub = /^tests\/unit\/([^/]+)\//.exec(file)?.[1];
  if (sub) return RENAMED[sub] ?? sub;
  return file.startsWith("tests/unit/") ? "unit (root files)" : (file.split("/")[1] ?? file);
}

const RENAMED: Record<string, string> = { security: "core", system_one: "system-one" };

export function checkParity(input: {
  python: string[];
  ts: TsCollection;
  exceptions: ParityException[];
  wpStatus: Record<string, string>;
  /** Globs of TS test files with no Python original (conformance/parity/ts-only.yaml). */
  tsOnly?: string[];
}): { errors: string[]; map: MapEntry[]; rows: Row[] } {
  const tsByPython = new Map(input.ts.nodes.map((n) => [n.python, n.ts]));
  const compiled = input.exceptions.map((e) => ({ e, re: globToRegExp(e.node) }));
  const errors: string[] = [];
  const map: MapEntry[] = [];
  const rows = new Map<string, Row>();
  for (const node of input.python) {
    const pkg = packageOf(node);
    const row = rows.get(pkg) ?? { package: pkg, python: 0, ported: 0, exceptions: 0, pending: 0 };
    rows.set(pkg, row);
    row.python++;
    const ts = tsByPython.get(node);
    if (ts) {
      row.ported++;
      map.push({ python: node, ts, status: "ported" });
      continue;
    }
    const hits = compiled.filter((c) => c.re.test(node)).map((c) => c.e);
    const hit = hits.find((e) => e.kind !== "pending") ?? hits[0];
    if (!hit) errors.push(`unmapped Python node (no TS test, no exception): ${node}`);
    else if (hit.kind === "pending") row.pending++;
    else row.exceptions++;
    map.push({ python: node, ts: hit?.into ?? null, status: hit?.kind ?? "unmapped" });
  }
  for (const e of input.exceptions) {
    if (e.kind === "pending" && input.wpStatus[e.owner] === "done") {
      errors.push(`pending entry "${e.node}": owner ${e.owner} is done in wp-status.yaml`);
    }
  }
  const tsOnly = (input.tsOnly ?? []).map(globToRegExp);
  for (const file of input.ts.headerless) {
    if (tsOnly.some((re) => re.test(file))) continue;
    errors.push(`TS test file lacks the "// Ported from" header: ${file}`);
  }
  const sorted = [...rows.values()].sort((a, b) => a.package.localeCompare(b.package));
  return { errors, map, rows: sorted };
}

export function formatTable(rows: Row[]): string {
  const total = rows.reduce(
    (t, r) => ({
      package: "TOTAL",
      python: t.python + r.python,
      ported: t.ported + r.ported,
      exceptions: t.exceptions + r.exceptions,
      pending: t.pending + r.pending,
    }),
    { package: "TOTAL", python: 0, ported: 0, exceptions: 0, pending: 0 },
  );
  const head = ["package", "python", "ported", "exceptions", "pending", "%"];
  const lines = [...rows, total].map((r) => [
    r.package,
    String(r.python),
    String(r.ported),
    String(r.exceptions),
    String(r.pending),
    `${(((r.ported + r.exceptions) / (r.python || 1)) * 100).toFixed(1)}%`,
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i]?.length ?? 0)));
  const fmt = (cells: string[]): string =>
    cells
      .map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0)))
      .join("  ");
  return [fmt(head), ...lines.map(fmt)].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const dir = join(root, "conformance", "parity");
  const { values } = parseArgs({ options: { python: { type: "string" } } });
  const read = (p: string): string => readFileSync(p, "utf8");
  const result = checkParity({
    python: JSON.parse(read(values.python ?? join(dir, "python-nodes.json"))) as string[],
    ts: collectTs(root),
    exceptions: parse(read(join(dir, "parity-exceptions.yaml"))) as ParityException[],
    wpStatus: parse(read(join(dir, "wp-status.yaml"))) as Record<string, string>,
    tsOnly: (parse(read(join(dir, "ts-only.yaml"))) as { file: string }[]).map((e) => e.file),
  });
  writeFileSync(join(dir, "parity-map.json"), `${JSON.stringify(result.map, null, 2)}\n`);
  console.log(formatTable(result.rows));
  for (const e of result.errors.slice(0, 50)) console.error(e);
  if (result.errors.length > 50) console.error(`... and ${result.errors.length - 50} more`);
  if (result.errors.length) {
    console.error(`parity:check failed with ${result.errors.length} error(s)`);
    process.exitCode = 1;
  }
}
