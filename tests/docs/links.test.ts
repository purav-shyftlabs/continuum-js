// TS-only: spec 08 §6.3 link check, offline. Every relative link in docs/**/*.md, docs/index.html,
// README.md and AGENTS.md must name a file or folder that exists (lychee's offline mode; lychee
// itself runs in CI). External URLs and pure #anchors are not checked here.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { markdownFiles, ROOT } from "./snippet-check.ts";

/** Link targets of a Markdown or HTML text: `](target)`, `href="target"`, `src="target"`. */
function linkTargets(text: string): string[] {
  const out: string[] = [];
  // Code is not prose: fenced blocks and inline code spans are dropped first.
  const prose = text
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "")
    .replace(/`[^`\n]*`/g, "");
  for (const m of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g))
    out.push(m[1] as string);
  for (const m of prose.matchAll(/\b(?:href|src)\s*=\s*"([^"]+)"/g)) out.push(m[1] as string);
  return out;
}

/** The local path a link names, or null for external links, anchors and templates. */
function localPath(target: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//") || target.startsWith("#")) {
    return null;
  }
  if (target.includes("{") || target.includes("__")) return null; // templated placeholders
  const path = decodeURIComponent(target.split("#")[0]?.split("?")[0] ?? "");
  return path || null;
}

describe("linkTargets", () => {
  it("finds every Markdown and HTML link target and none inside code", () => {
    const target = fc.stringMatching(/^[a-z0-9_./-]{1,20}$/);
    fc.assert(
      fc.property(
        fc.array(target, { maxLength: 6 }),
        fc.array(target, { maxLength: 3 }),
        (md, code) => {
          const text = [
            ...md.map((t, i) => (i % 2 ? `see [x](${t}) here` : `<a href="${t}">x</a>`)),
            ...code.map((t) => `\`[x](${t})\``),
            "```",
            ...code.map((t) => `[x](${t})`),
            "```",
          ].join("\n");
          expect(linkTargets(text).sort()).toEqual([...md].sort());
        },
      ),
    );
  });
});

describe("relative links", () => {
  const pages = [
    ...markdownFiles(join(ROOT, "docs")),
    join(ROOT, "docs", "index.html"),
    join(ROOT, "README.md"),
    join(ROOT, "AGENTS.md"),
  ].filter((p) => existsSync(p));

  it("every relative link resolves to a file in the repo", () => {
    const broken: string[] = [];
    for (const page of pages) {
      for (const target of linkTargets(readFileSync(page, "utf8"))) {
        const path = localPath(target);
        if (path === null) continue;
        const abs = path.startsWith("/") ? join(ROOT, path) : resolve(dirname(page), path);
        if (!existsSync(abs)) broken.push(`${relative(ROOT, page)}: ${target}`);
      }
    }
    expect(broken, `${pages.length} pages checked`).toEqual([]);
  });
});
