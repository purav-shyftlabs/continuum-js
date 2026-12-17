// Loads one js-tiktoken rank table when its encoding is first built, instead of importing all six at
// startup (about 10 MB of heap held as module source strings for the life of the process). Loading
// is synchronous, as `countTokens` is: the file is read and parsed through
// `process.getBuiltinModule` (Node 22.3+, Bun, Deno), so nothing keeps the table once it is parsed.
// Where that file cannot be reached (a bundled app such as Next.js, a deploy that ships only the files
// an import names, or a runtime without `process.getBuiltinModule`), the table is imported by name,
// which bundlers and deploy tracers follow: `ensureRanks` starts that import and resolves once the
// table is ready, and the LLM client awaits it before counting.
import type { TiktokenBPE } from "js-tiktoken/lite";

const RANK_FILES = ["gpt2", "r50k_base", "p50k_base", "p50k_edit", "cl100k_base", "o200k_base"];

interface RankReader {
  /** The table file's path; throws if it is not on disk. */
  resolve(file: string): string;
  read(path: string): TiktokenBPE;
}

/**
 * Reads `js-tiktoken/ranks/<file>` (its CJS build, `module.exports = <JSON>;`) as text and parses it,
 * so no module record keeps the table alive after the encoding is built.
 */
function nodeReader(): RankReader | null {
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
    return {
      resolve: (file) => req.resolve(`js-tiktoken/ranks/${file}`),
      read: (path) => {
        const src = fs.readFileSync(path, "utf8");
        const start = src.indexOf("{");
        const end = src.lastIndexOf("}");
        return JSON.parse(src.slice(start, end + 1)) as TiktokenBPE;
      },
    };
  } catch {
    return null;
  }
}

/** The file's path when the synchronous reader can reach it, else null. */
function readablePath(file: string): string | null {
  if (!reader) return null;
  try {
    return reader.resolve(file);
  } catch {
    return null;
  }
}

// Static specifiers so bundlers and deploy tracers see them.
const IMPORTS: Record<string, () => Promise<{ default: TiktokenBPE }>> = {
  gpt2: () => import("js-tiktoken/ranks/gpt2"),
  r50k_base: () => import("js-tiktoken/ranks/r50k_base"),
  p50k_base: () => import("js-tiktoken/ranks/p50k_base"),
  p50k_edit: () => import("js-tiktoken/ranks/p50k_edit"),
  cl100k_base: () => import("js-tiktoken/ranks/cl100k_base"),
  o200k_base: () => import("js-tiktoken/ranks/o200k_base"),
};

const reader = nodeReader();
const imported = new Map<string, TiktokenBPE>();
const importing = new Map<string, Promise<void>>();

function checkFile(file: string): void {
  if (!RANK_FILES.includes(file)) throw new Error(`Unknown rank table ${file}`);
}

/**
 * Make the rank table `file` loadable synchronously: resolves at once when it can be read from disk,
 * otherwise once its import settles. Never rejects (a failed import leaves counting on the estimate).
 */
export function ensureRanks(file: string): Promise<void> {
  checkFile(file);
  if (imported.has(file) || readablePath(file)) return Promise.resolve();
  let pending = importing.get(file);
  if (!pending) {
    pending = (IMPORTS[file] as () => Promise<{ default: TiktokenBPE }>)().then(
      (m) => {
        imported.set(file, m.default);
      },
      () => {
        importing.delete(file); // retry on the next call
      },
    );
    importing.set(file, pending);
  }
  return pending;
}

/** The js-tiktoken rank table `file` (e.g. "cl100k_base"). */
export function loadRanks(file: string): TiktokenBPE {
  checkFile(file);
  const ranks = imported.get(file);
  if (ranks) return ranks;
  const path = readablePath(file);
  if (path) return (reader as RankReader).read(path);
  void ensureRanks(file);
  throw new Error(`js-tiktoken rank table ${file} is still loading`);
}
