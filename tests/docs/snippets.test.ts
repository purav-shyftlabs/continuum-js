// TS-only: spec 08 §6.3 docs check. Every ```ts block in docs/**/*.md, README.md and AGENTS.md
// type-checks against the workspace packages, in one TypeScript program (the generalisation of
// Python's test_docs_agent_imports.py and test_docs_session_examples.py). ```ts nocheck is skipped.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  documentedPages,
  extractTsBlocks,
  formatErrors,
  ROOT,
  type Snippet,
  typecheckSnippets,
} from "./snippet-check.ts";

describe("extractTsBlocks", () => {
  // A generated page: paragraphs and fenced blocks of several languages, some ts blocks nocheck.
  const line = fc.stringMatching(/^[a-z ]{0,20}$/);
  const block = fc.record({
    lang: fc.constantFrom("ts", "typescript", "ts nocheck", "python", "bash", ""),
    fence: fc.constantFrom("```", "````", "~~~"),
    body: fc.array(line, { maxLength: 4 }),
  });
  const page = fc.array(
    fc.oneof(
      line.map((t) => ({ text: t })),
      block,
    ),
    { maxLength: 12 },
  );

  it("returns exactly the checked ts blocks, in order, with their first code line", () => {
    fc.assert(
      fc.property(page, (parts) => {
        const lines: string[] = [];
        const expected: Snippet[] = [];
        for (const p of parts) {
          if ("text" in p) {
            lines.push(p.text);
            continue;
          }
          lines.push(`${p.fence}${p.lang}`);
          if (p.lang === "ts" || p.lang === "typescript") {
            expected.push({ file: "p.md", line: lines.length + 1, code: p.body.join("\n") });
          }
          lines.push(...p.body, p.fence);
        }
        expect(extractTsBlocks(lines.join("\n"), "p.md")).toEqual(expected);
      }),
    );
  });
});

describe("docs ts blocks", () => {
  const pages = documentedPages();
  const snippets = pages.flatMap((p) => extractTsBlocks(readFileSync(p, "utf8"), p));
  const work = mkdtempSync(join(tmpdir(), "continuum-doc-snippets-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it.skipIf(snippets.length === 0)(
    "every ts block type-checks",
    () => {
      const errors = typecheckSnippets(snippets, work);
      const failing = [...new Set(errors.map((e) => relative(ROOT, e.file)))].sort();
      expect(
        formatErrors(errors),
        `${snippets.length} blocks from ${pages.length} pages; failing pages: ${failing.join(", ")}`,
      ).toBe("");
    },
    300_000,
  );
});
