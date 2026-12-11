// Loads one js-tiktoken rank table when its encoding is first built, instead of importing all six at
// startup (about 10 MB of heap held as module source strings for the life of the process). Loading
// is synchronous, as `countTokens` is: the file is read and parsed through
// `process.getBuiltinModule` (Node 22.3+, Bun, Deno), so nothing keeps the table once it is parsed.
// On a runtime without it, the six tables are imported asynchronously when this module loads, which
// is done long before the first count (an LLM call is async).
import type { TiktokenBPE } from "js-tiktoken/lite";

const RANK_FILES = ["gpt2", "r50k_base", "p50k_base", "p50k_edit", "cl100k_base", "o200k_base"];

type ReadRanks = (file: string) => TiktokenBPE;

/**
 * Reads `js-tiktoken/ranks/<file>` (its CJS build, `module.exports = <JSON>;`) as text and parses it,
 * so no module record keeps the table alive after the encoding is built.
 */
function nodeReader(): ReadRanks | null {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule !== "function") return null;
  try {
    const mod = proc.getBuiltinModule("node:module") as
      | { createRequire(from: string): { resolve(id: string): string } }
      | undefined;
    const fs = proc.getBuiltinModule("node:fs") as
      | { readFileSync(path: string, encoding: "utf8"): string }
      | undefined;
    if (!mod || !fs) return null;
    const req = mod.createRequire(import.meta.url);
    return (file) => {
      const src = fs.readFileSync(req.resolve(`js-tiktoken/ranks/${file}`), "utf8");
      const start = src.indexOf("{");
      const end = src.lastIndexOf("}");
      return JSON.parse(src.slice(start, end + 1)) as TiktokenBPE;
    };
  } catch {
    return null;
  }
}

const readRanks = nodeReader();
const imported = new Map<string, TiktokenBPE>();
if (!readRanks) {
  // Static specifiers so bundlers see them; each settles into `imported`.
  const imports: Record<string, () => Promise<{ default: TiktokenBPE }>> = {
    gpt2: () => import("js-tiktoken/ranks/gpt2"),
    r50k_base: () => import("js-tiktoken/ranks/r50k_base"),
    p50k_base: () => import("js-tiktoken/ranks/p50k_base"),
    p50k_edit: () => import("js-tiktoken/ranks/p50k_edit"),
    cl100k_base: () => import("js-tiktoken/ranks/cl100k_base"),
    o200k_base: () => import("js-tiktoken/ranks/o200k_base"),
  };
  for (const file of RANK_FILES) {
    imports[file]?.().then(
      (m) => imported.set(file, m.default),
      () => undefined,
    );
  }
}

/** The js-tiktoken rank table `file` (e.g. "cl100k_base"). */
export function loadRanks(file: string): TiktokenBPE {
  if (!RANK_FILES.includes(file)) throw new Error(`Unknown rank table ${file}`);
  if (readRanks) return readRanks(file);
  const ranks = imported.get(file);
  if (!ranks) throw new Error(`js-tiktoken rank table ${file} is still loading`);
  return ranks;
}
