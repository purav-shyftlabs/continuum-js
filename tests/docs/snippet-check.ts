// Helpers for tests/docs (spec 08 §6.3): extract ```ts blocks from Markdown and type-check them
// in one TypeScript program against the workspace packages' sources (no build needed).
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const ROOT: string = fileURLToPath(new URL("../..", import.meta.url));

/** One fenced code block: where it starts (1-based line of its first code line) and its text. */
export interface Snippet {
  file: string;
  line: number;
  code: string;
}

/** A compiler error inside a snippet, mapped back to the page line. */
export interface SnippetError {
  file: string;
  line: number;
  message: string;
}

// ```ts / ```typescript, optionally followed by words; "nocheck" among them skips the block.
const FENCE = /^(\s*)(`{3,}|~{3,})\s*(ts|typescript)\b([^\n]*)$/;

/** Every ```ts block of a Markdown text, except those marked `nocheck`. */
export function extractTsBlocks(markdown: string, file: string): Snippet[] {
  const lines = markdown.split("\n");
  const out: Snippet[] = [];
  let open: { fence: string; skip: boolean; start: number; body: string[] } | null = null;
  let other: string | null = null; // the fence of a non-ts block being skipped
  for (const [i, line] of lines.entries()) {
    if (open) {
      if (line.trim() === open.fence) {
        if (!open.skip) out.push({ file, line: open.start, code: open.body.join("\n") });
        open = null;
      } else open.body.push(line);
      continue;
    }
    if (other) {
      if (line.trim() === other) other = null;
      continue;
    }
    const m = FENCE.exec(line);
    if (m) {
      const words = (m[4] ?? "").split(/[\s,{}]+/);
      open = { fence: m[2] as string, skip: words.includes("nocheck"), start: i + 2, body: [] };
      continue;
    }
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) other = fence[1] as string;
  }
  return out;
}

/** Markdown files under `dir` (recursive), skipping node_modules and dot folders. */
export function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...markdownFiles(path));
    else if (name.endsWith(".md")) out.push(path);
  }
  return out.sort();
}

/** The pages spec 08 §6.3 checks: docs/**, README.md and AGENTS.md. */
export function documentedPages(root: string = ROOT): string[] {
  const pages = [...markdownFiles(join(root, "docs"))];
  for (const f of ["README.md", "AGENTS.md"]) {
    try {
      if (statSync(join(root, f)).isFile()) pages.push(join(root, f));
    } catch {}
  }
  return pages;
}

/** `@shyftlabs/continuum-<pkg>[/<sub>]` -> its source file, read from each package.json `exports`. */
export function workspacePaths(root: string = ROOT): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  for (const dir of readdirSync(join(root, "packages"))) {
    let pkg: { name?: string; exports?: Record<string, unknown> };
    try {
      pkg = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (!pkg.name || !pkg.exports) continue;
    for (const [key, value] of Object.entries(pkg.exports)) {
      const target = entryOf(value);
      if (!target || key === "./package.json") continue;
      const src = target.replace(/^\.\/dist\//, "./src/").replace(/\.(c|m)?js$/, ".ts");
      const spec = key === "." ? pkg.name : `${pkg.name}/${key.slice(2)}`;
      paths[spec] = [join(root, "packages", dir, src)];
    }
  }
  return paths;
}

function entryOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    return entryOf(v.import) ?? entryOf(v.default) ?? entryOf(v.types);
  }
  return undefined;
}

/**
 * Links the third-party packages the workspace packages depend on (zod, openai, ...) and
 * `@types/node` into `<workDir>/node_modules`, so snippets resolve them as a user's project would,
 * at the versions the SDK uses. `@shyftlabs/continuum-*` resolves through `paths` instead.
 */
export function linkDependencies(workDir: string, root: string = ROOT): void {
  const nm = join(workDir, "node_modules");
  mkdirSync(join(nm, "@types"), { recursive: true });
  const link = (target: string, name: string): void => {
    if (!existsSync(join(nm, name))) symlinkSync(target, join(nm, name), "dir");
  };
  link(join(root, "node_modules", "@types", "node"), "@types/node");
  // Sorted: the first package that has a dependency wins, and readdir order differs by filesystem
  // (Linux CI picked tools' newer zod over the one the other packages use).
  for (const dir of readdirSync(join(root, "packages")).sort()) {
    const pkgNm = join(root, "packages", dir, "node_modules");
    if (!existsSync(pkgNm)) continue;
    for (const name of readdirSync(pkgNm)) {
      if (name.startsWith(".") || name === "@shyftlabs") continue;
      if (!name.startsWith("@")) {
        link(join(pkgNm, name), name);
        continue;
      }
      mkdirSync(join(nm, name), { recursive: true });
      for (const sub of readdirSync(join(pkgNm, name)))
        link(join(pkgNm, name, sub), `${name}/${sub}`);
    }
  }
}

/** Compiler options of the snippet project: what a user's strict ESM project would set. */
export function snippetOptions(root: string = ROOT): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2023,
    lib: ["lib.es2023.d.ts"],
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    types: ["node"],
    paths: workspacePaths(root),
  };
}

/**
 * Writes each snippet to `<workDir>/snippet-<n>.mts` (an ES module, so top-level await works and
 * blocks do not share a scope), builds one program and returns the errors located in snippets.
 * `prelude` is prepended to every snippet (its lines are not counted in reported line numbers).
 */
export function typecheckSnippets(
  snippets: Snippet[],
  workDir: string,
  prelude = "",
  root: string = ROOT,
): SnippetError[] {
  mkdirSync(workDir, { recursive: true });
  linkDependencies(workDir, root);
  const preludeLines = prelude ? prelude.split("\n").length : 0;
  const files = snippets.map((s, i) => {
    const path = join(workDir, `snippet-${i}.mts`);
    writeFileSync(path, `${prelude}${prelude ? "\n" : ""}${s.code}\nexport {};\n`);
    return path;
  });
  const program = ts.createProgram(files, snippetOptions(root));
  const errors: SnippetError[] = [];
  for (const d of program.getGlobalDiagnostics()) {
    errors.push({ file: "(global)", line: 0, message: flatten(d) });
  }
  for (const [i, path] of files.entries()) {
    const sf = program.getSourceFile(path);
    const s = snippets[i] as Snippet;
    if (!sf) {
      errors.push({ file: s.file, line: s.line, message: "snippet not part of the program" });
      continue;
    }
    for (const d of [
      ...program.getSyntacticDiagnostics(sf),
      ...program.getSemanticDiagnostics(sf),
    ]) {
      const at = d.start === undefined ? 0 : sf.getLineAndCharacterOfPosition(d.start).line;
      errors.push({ file: s.file, line: s.line + at - preludeLines, message: flatten(d) });
    }
  }
  return errors;
}

function flatten(d: ts.Diagnostic): string {
  return `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
}

/** `path:line  message` lines, paths relative to the repo root. */
export function formatErrors(errors: SnippetError[], root: string = ROOT): string {
  return errors.map((e) => `${relative(root, e.file)}:${e.line}  ${e.message}`).join("\n");
}
