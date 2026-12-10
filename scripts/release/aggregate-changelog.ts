// Groups the release's changesets into the root CHANGELOG.md under `## [x.y.z] — YYYY-MM-DD`, in the
// Keep a Changelog sections of the Python repo (spec 08 §5.6). Runs right after `changeset version`,
// which has already deleted the changeset files, so the entries are read back from each package's
// CHANGELOG.md section for the new version.
//   node scripts/release/aggregate-changelog.ts [--root DIR] [--date YYYY-MM-DD]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** Section tags in the order they appear in a release (the Python CHANGELOG order). */
export const SECTIONS = [
  "Security",
  "Added",
  "Changed",
  "Fixed",
  "Deprecated",
  "Removed",
  "Known limits",
] as const;

const TAG = new RegExp(`^\\[(${SECTIONS.join("|")})\\]\\s*`);

/** The entries (`- ...` bullets plus their indented lines) under `## <version>` of a package changelog. */
export function releaseEntries(changelog: string, version: string): string[] {
  const lines = changelog.split("\n");
  const start = lines.indexOf(`## ${version}`);
  if (start < 0) return [];
  const entries: string[][] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (line.startsWith("- ")) entries.push([line.slice(2)]);
    else if (line.startsWith("  ") && entries.length) entries.at(-1)?.push(line.slice(2));
  }
  return (
    entries
      .map((e) => e.join("\n").trimEnd())
      // changesets' own bump notes, and the `<commit>: ` prefix it adds when git is available.
      .filter((e) => !e.startsWith("Updated dependencies"))
      .map((e) => e.replace(/^[0-9a-f]{7,40}: /, ""))
  );
}

/** Renders the release block. Throws on an entry without a section tag. */
export function renderRelease(entries: string[], version: string, date: string): string {
  const bySection = new Map<string, string[]>();
  for (const entry of new Set(entries)) {
    const m = TAG.exec(entry);
    if (!m?.[1]) throw new Error(`changeset summary has no section tag: ${entry.split("\n")[0]}`);
    const body = entry.slice(m[0].length).replaceAll("\n", "\n  ");
    bySection.set(m[1], [...(bySection.get(m[1]) ?? []), `- ${body}`]);
  }
  const parts = [`## [${version}] — ${date}`];
  for (const s of SECTIONS) {
    const items = bySection.get(s);
    if (items) parts.push(`### ${s}\n${items.join("\n")}`);
  }
  return `${parts.join("\n\n")}\n`;
}

/** Inserts the release block after `## [Unreleased]` (before the previous release). Idempotent. */
export function insertRelease(rootChangelog: string, block: string, version: string): string {
  if (rootChangelog.includes(`\n## [${version}] `)) return rootChangelog;
  const lines = rootChangelog.split("\n");
  const unreleased = lines.indexOf("## [Unreleased]");
  let at = lines.findIndex((l, i) => i > unreleased && l.startsWith("## ["));
  if (at < 0) at = lines.length;
  const before = lines.slice(0, at).join("\n").trimEnd();
  const after = lines.slice(at).join("\n");
  return `${before}\n\n${block}${after ? `\n${after}` : ""}`;
}

function main(): number {
  const { values } = parseArgs({ options: { root: { type: "string" }, date: { type: "string" } } });
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), "../.."));
  const date = values.date ?? new Date().toISOString().slice(0, 10);
  const pkgDirs = readdirSync(join(root, "packages")).map((d) => join(root, "packages", d));
  const published = pkgDirs.filter((d) => {
    const p = join(d, "package.json");
    return existsSync(p) && !JSON.parse(readFileSync(p, "utf8")).private;
  });
  // The changesets "fixed" group gives every published package the same version.
  const versions = new Set(
    published.map((d) => JSON.parse(readFileSync(join(d, "package.json"), "utf8")).version),
  );
  if (versions.size !== 1) {
    console.error(
      `aggregate-changelog: packages disagree on the version: ${[...versions].join(", ")}`,
    );
    return 1;
  }
  const version = [...versions][0] as string;
  const entries = published.flatMap((d) => {
    const c = join(d, "CHANGELOG.md");
    return existsSync(c) ? releaseEntries(readFileSync(c, "utf8"), version) : [];
  });
  if (!entries.length) {
    console.log(`aggregate-changelog: no entries for ${version}; CHANGELOG.md unchanged`);
    return 0;
  }
  const file = join(root, "CHANGELOG.md");
  const block = renderRelease(entries, version, date);
  writeFileSync(file, insertRelease(readFileSync(file, "utf8"), block, version));
  console.log(
    `aggregate-changelog: wrote ## [${version}] — ${date} (${new Set(entries).size} entries)`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`aggregate-changelog: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
