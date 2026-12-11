// Generated changesets go through the real `changeset version`, then the aggregator; checks that every
// summary lands once under its section in the root CHANGELOG.md and that nothing else changes.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderRelease, SECTIONS } from "../aggregate-changelog.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(repo, "scripts/release/aggregate-changelog.ts");
const changesetBin = join(repo, "node_modules/@changesets/cli/bin.js");
const PKGS = ["@shyftlabs/continuum-a", "@shyftlabs/continuum-b", "@shyftlabs/continuum-c"];
const HEAD = "# Changelog\n\nIntro.\n\n## [Unreleased]\n\n### Added\n- pending work\n";
const PREV = "## [1.0.0] — 2026-01-01\n\n### Fixed\n- old fix\n";

const word = fc.stringMatching(/^[a-z]{1,8}$/);
const changeset = fc.record({
  pkgs: fc.subarray(PKGS, { minLength: 1 }),
  bump: fc.constantFrom("patch", "minor"),
  section: fc.constantFrom(...SECTIONS),
  breaking: fc.boolean(),
  words: fc.array(word, { minLength: 1, maxLength: 6 }),
  more: fc.option(fc.array(word, { minLength: 1, maxLength: 6 }), { nil: undefined }),
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aggregate-changelog-"));
  mkdirSync(join(dir, ".changeset"));
  writeFileSync(join(dir, "package.json"), '{"name":"root","private":true}');
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  writeFileSync(
    join(dir, ".changeset/config.json"),
    JSON.stringify({
      changelog: "@changesets/cli/changelog",
      commit: false,
      fixed: [["@shyftlabs/continuum-*"]],
      access: "public",
      baseBranch: "dev",
      updateInternalDependencies: "patch",
      ignore: [],
    }),
  );
  for (const name of PKGS) {
    const d = join(dir, "packages", name.split("/")[1] as string);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  }
  mkdirSync(join(dir, "packages/private"));
  writeFileSync(
    join(dir, "packages/private/package.json"),
    '{"name":"@shyftlabs/continuum-test-utils","version":"0.0.0","private":true}',
  );
  writeFileSync(join(dir, "CHANGELOG.md"), `${HEAD}\n${PREV}`);
  return dir;
}

const aggregate = (dir: string) =>
  spawnSync("node", [script, "--root", dir, "--date", "2026-12-10"], { encoding: "utf8" });

describe("aggregate-changelog", () => {
  it("groups generated changesets under their sections, once each, after `changeset version`", () => {
    fc.assert(
      fc.property(fc.array(changeset, { minLength: 1, maxLength: 6 }), (sets) => {
        const dir = workspace();
        try {
          const summaries = sets.map((s, i) => {
            const first = `${s.breaking ? "BREAKING: " : ""}entry${i} ${s.words.join(" ")}`;
            return { section: s.section, first, more: s.more?.join(" ") };
          });
          sets.forEach((s, i) => {
            const sm = summaries[i];
            const front = s.pkgs.map((p) => `"${p}": ${s.bump}`).join("\n");
            const body = `[${sm?.section}] ${sm?.first}${sm?.more ? `\n${sm.more}` : ""}`;
            writeFileSync(join(dir, `.changeset/cs-${i}.md`), `---\n${front}\n---\n\n${body}\n`);
          });
          execFileSync("node", [changesetBin, "version"], { cwd: dir, stdio: "ignore" });
          const version = JSON.parse(
            readFileSync(join(dir, "packages/continuum-a/package.json"), "utf8"),
          ).version;

          expect(aggregate(dir).status).toBe(0);
          const out = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
          const heading = `## [${version}] — 2026-12-10`;
          expect(out.startsWith(`${HEAD}\n${heading}\n`)).toBe(true);
          expect(out.endsWith(`\n${PREV}`)).toBe(true);
          const block = out.slice(HEAD.length + 1, out.length - PREV.length);

          const used = SECTIONS.filter((s) => summaries.some((m) => m.section === s));
          expect([...block.matchAll(/^### (.+)$/gm)].map((m) => m[1])).toEqual(used);
          for (const { section, first, more } of summaries) {
            const line = `- ${first}${more ? `\n  ${more}` : ""}\n`;
            expect(block.split(line).length - 1).toBe(1);
            const owner = block
              .slice(0, block.indexOf(line))
              .match(/^### (.+)$/gm)
              ?.at(-1);
            expect(owner).toBe(`### ${section}`);
          }

          expect(aggregate(dir).status).toBe(0);
          expect(readFileSync(join(dir, "CHANGELOG.md"), "utf8")).toBe(out);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 4 },
    );
  }, 120_000);

  it("rejects an entry without a section tag", () => {
    fc.assert(
      fc.property(fc.array(word, { minLength: 1 }), (words) => {
        const text = words.join(" ");
        expect(() => renderRelease([`[Added] ok`, text], "1.0.1", "2026-12-10")).toThrow(
          /no section tag/,
        );
      }),
    );
  });
});
