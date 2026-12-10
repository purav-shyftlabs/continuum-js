// Lists every TS test (`vitest list --json`, all projects) and maps it to the Python node id it ports,
// read from the file's first line: `// Ported from <python file> @ continuum 2.1.0 (<sha>)` (spec 08 §3.2).
// Run: node scripts/parity/collect-ts.ts  (prints the TS nodes as JSON)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export interface VitestEntry {
  name: string;
  file: string;
}

/** A TS test and the Python node id it ports. */
export interface TsNode {
  python: string;
  ts: string;
}

export interface TsCollection {
  nodes: TsNode[];
  /** Test files whose first line is neither a "Ported from" nor a "TS-only" header. */
  headerless: string[];
}

const HEADER = /^\/\/ Ported from (\S+\.py) @ continuum /;
// Opt-out for tests with no Python original (golden vectors, test-utils self-tests).
const TS_ONLY = /^\/\/ TS-only\b/;

/** The Python file named by a `// Ported from` header line, or undefined. */
export function parseHeader(firstLine: string): string | undefined {
  return HEADER.exec(firstLine)?.[1];
}

/**
 * `<python file>::<describe>::<it>` from a vitest name ("A > B > C"). The top-level
 * `describe(<python module name>)` that holds module-level tests is dropped, as pytest has no such level.
 */
export function toNodeId(pyFile: string, vitestName: string): string {
  const parts = vitestName.split(" > ");
  if (parts.length > 1 && parts[0] === basename(pyFile, ".py")) parts.shift();
  return [pyFile, ...parts].join("::");
}

export function mapEntries(
  entries: VitestEntry[],
  firstLine: (file: string) => string,
  root: string,
): TsCollection {
  const nodes: TsNode[] = [];
  const headerless = new Set<string>();
  for (const { name, file } of entries) {
    const line = firstLine(file);
    const py = parseHeader(line);
    const rel = relative(root, file);
    if (py) nodes.push({ python: toNodeId(py, name), ts: `${rel} > ${name}` });
    else if (!TS_ONLY.test(line)) headerless.add(rel);
  }
  return { nodes, headerless: [...headerless].sort() };
}

export function collectTs(root: string): TsCollection {
  const dir = mkdtempSync(join(tmpdir(), "parity-"));
  try {
    const out = join(dir, "list.json");
    // --staticParse=false: vitest 5's static parser misses tests registered by helpers (defineArea).
    execFileSync("pnpm", ["exec", "vitest", "list", "--staticParse=false", `--json=${out}`], {
      cwd: root,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const entries = JSON.parse(readFileSync(out, "utf8")) as VitestEntry[];
    const cache = new Map<string, string>();
    const firstLine = (file: string): string => {
      if (!cache.has(file)) cache.set(file, readFileSync(file, "utf8").split("\n", 1)[0] ?? "");
      return cache.get(file) ?? "";
    };
    return mapEntries(entries, firstLine, root);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  console.log(JSON.stringify(collectTs(root), null, 2));
}
