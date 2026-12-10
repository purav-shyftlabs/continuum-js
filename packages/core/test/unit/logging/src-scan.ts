// Logging calls in every package's src/, parsed with the TypeScript compiler: the TS form of the
// Python tests that walk continuum's AST for log_id() and logger arguments.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGES = fileURLToPath(new URL("../../../../", import.meta.url));
export const LEVEL_METHODS: ReadonlySet<string> = new Set([
  "debug",
  "info",
  "warning",
  "error",
  "critical",
  "exception",
]);

export interface Call {
  loc: string;
  node: ts.CallExpression;
}

function sources(): string[] {
  return readdirSync(PACKAGES, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => {
      const src = join(PACKAGES, d.name, "src");
      try {
        return readdirSync(src, { recursive: true, encoding: "utf8" })
          .filter((f) => f.endsWith(".ts"))
          .map((f) => join(src, f));
      } catch {
        return [];
      }
    });
}

let cached: Call[] | undefined;

// Callers only look at logger/_logger and logId calls; a file naming neither is not parsed (a full
// parse of every src file is what timed out on loaded runners).
const MENTIONS = /\b_?logger\b|\blogId\b/;

/**
 * Every call expression in the packages/<p>/src/**.ts files that mention a logger or logId,
 * parsed once per test file.
 */
export function calls(): Call[] {
  if (cached) return cached;
  const out: Call[] = [];
  for (const path of sources()) {
    const text = readFileSync(path, "utf8");
    if (!MENTIONS.test(text)) continue;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        out.push({ loc: `${relative(PACKAGES, path)}:${line}`, node });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  cached = out;
  return out;
}

/** `logger.info(...)` / `_logger.warning(...)`: the call's level method, else undefined. */
export function loggerMethod(node: ts.CallExpression): string | undefined {
  const e = node.expression;
  if (!ts.isPropertyAccessExpression(e) || !ts.isIdentifier(e.expression)) return undefined;
  if (!["logger", "_logger"].includes(e.expression.text)) return undefined;
  return LEVEL_METHODS.has(e.name.text) ? e.name.text : undefined;
}

/** True when the subtree holds `x.slice(...)`, `x.substring(...)` or `x.substr(...)`. */
export function hasSlice(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ["slice", "substring", "substr"].includes(node.expression.name.text)
  ) {
    return true;
  }
  return ts.forEachChild(node, hasSlice) ?? false;
}
