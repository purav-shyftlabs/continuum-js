// Checks the tarballs `pnpm pack` made for a release (spec 08 §5.7): each one ships LICENSE, NOTICE,
// README.md and every file its package.json points at (exports, main, types, bin), carries the release
// version with no `workspace:` ranges left, and has no tests, sources, env files or secrets in it.
//   node scripts/release/check-tarballs.ts <dir with .tgz files> <expected version>
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED = ["package.json", "LICENSE", "NOTICE", "README.md"];
const FORBIDDEN =
  /(^|\/)(test|tests|__tests__|src)\/|\.(test|spec)\.[cm]?[jt]s$|(^|\/)\.env(?!\.template$)|\.tsbuildinfo$|\.tgz$/;
const SECRET =
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{36}\b|\bxox[abp]-[A-Za-z0-9-]{20,}/;
const DEP_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

/** Every file path a package.json points at (exports, main, module, types, bin), without `./`. */
export function referencedFiles(pkg: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.add(v.replace(/^\.\//, ""));
    else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  for (const key of ["exports", "main", "module", "types", "bin"]) walk(pkg[key]);
  return [...out].filter((f) => !f.includes("*"));
}

/** Problems with one packed package: its file list (without the `package/` prefix) and package.json. */
export function tarballProblems(
  files: string[],
  pkg: Record<string, unknown>,
  version: string,
): string[] {
  const have = new Set(files);
  const problems = [...REQUIRED, ...referencedFiles(pkg)]
    .filter((f) => !have.has(f))
    .map((f) => `missing ${f}`);
  problems.push(...files.filter((f) => FORBIDDEN.test(f)).map((f) => `should not ship ${f}`));
  if (pkg.version !== version) problems.push(`version ${String(pkg.version)}, expected ${version}`);
  for (const field of DEP_FIELDS) {
    for (const [dep, range] of Object.entries((pkg[field] as Record<string, string>) ?? {})) {
      if (range.startsWith("workspace:")) problems.push(`${field}.${dep} is still ${range}`);
    }
  }
  return problems;
}

function main(dir: string, version: string): number {
  const tgzs = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
  let failed = 0;
  let checked = 0;
  for (const tgz of tgzs) {
    const path = join(dir, tgz);
    const files = execFileSync("tar", ["-tzf", path], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((f) => f.replace(/^package\//, ""));
    const pkg = JSON.parse(
      execFileSync("tar", ["-xzOf", path, "package/package.json"], { encoding: "utf8" }),
    );
    const content = execFileSync("tar", ["-xzOf", path], { maxBuffer: 1 << 30 }).toString("latin1");
    if (pkg.private) {
      console.log(`skip ${pkg.name}: private, never published`);
      continue;
    }
    checked++;
    const problems = tarballProblems(files, pkg, version);
    if (SECRET.test(content)) problems.push("content matches a secret pattern");
    const dts = files.filter((f) => /\.d\.c?ts$/.test(f)).length;
    console.log(
      `${problems.length ? "FAIL" : "ok  "} ${pkg.name}@${pkg.version}: ${files.length} files, ${dts} .d.ts`,
    );
    for (const p of problems) console.log(`       ${p}`);
    failed += problems.length ? 1 : 0;
  }
  console.log(`${checked - failed}/${checked} published tarballs ok`);
  return failed || !checked ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, version] = process.argv.slice(2);
  if (!dir || !version) {
    console.error("usage: check-tarballs.ts <dir> <version>");
    process.exitCode = 2;
  } else process.exitCode = main(dir, version);
}
