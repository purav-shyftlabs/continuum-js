// Ported from tests/unit/test_framer_component_in_sync.py @ continuum 2.1.0 (fa2f7de)
//
// docs/framer/ContinuumDocs.tsx is generated from docs/index.html. The generator stamps a sha256 of
// the source it read into the output header (`// source-sha256: <hex>`), so the check is a hash
// comparison, not a rebuild: it cannot leave the working tree dirty. It verifies the generator was run
// against the current source, not that its output is correct.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { transformMediaToClasses } from "../../docs/framer/build-framer.ts";
import { ROOT } from "./snippet-check.ts";

const SOURCE = join(ROOT, "docs", "index.html");
const COMPONENT = join(ROOT, "docs", "framer", "ContinuumDocs.tsx");
const GENERATOR = join(ROOT, "docs", "framer", "build-framer.ts");
const TEMPLATE = join(ROOT, "docs", "framer", "component.tsx.tpl");

const STAMP = /^\/\/ source-sha256: ([0-9a-f]{64})$/m;
const REGENERATE = "run `pnpm docs:framer` and commit the result";

function stampedHash(): string | null {
  // Only the header is scanned: the body is ~350 KB of escaped HTML that could contain anything.
  const head = readFileSync(COMPONENT, "utf8").slice(0, 2000);
  return STAMP.exec(head)?.[1] ?? null;
}

const sourceHash = (): string =>
  createHash("sha256").update(readFileSync(SOURCE, "utf8"), "utf8").digest("hex");

describe.skipIf(!existsSync(COMPONENT) || !existsSync(SOURCE))(
  "test_framer_component_in_sync",
  () => {
    it("test_the_component_carries_a_source_stamp", () => {
      // A missing stamp reads exactly like a passing comparison.
      expect(
        stampedHash(),
        "ContinuumDocs.tsx has no `// source-sha256:` header line. Either the generator stopped " +
          `emitting it, or the file was hand-edited — ${REGENERATE}.`,
      ).not.toBeNull();
    });

    it("test_the_generator_still_emits_the_stamp", () => {
      expect(existsSync(GENERATOR), "the generator is missing; the stamp cannot be refreshed").toBe(
        true,
      );
      // The TS generator keeps the TSX text in a template file; the stamp line lives there.
      expect(
        readFileSync(TEMPLATE, "utf8"),
        "build-framer.ts no longer emits `source-sha256`, so the sync check above would pass forever " +
          "against a stale stamp",
      ).toContain("source-sha256");
      expect(
        readFileSync(GENERATOR, "utf8"),
        "build-framer.ts no longer fills __SOURCE_SHA256__ in the template",
      ).toContain("SOURCE_SHA256");
    });

    it("test_the_component_was_generated_from_the_current_html", () => {
      const stamped = stampedHash();
      const actual = sourceHash();
      expect(
        stamped,
        `docs/index.html has changed since ContinuumDocs.tsx was generated (stamped ` +
          `${stamped?.slice(0, 12)}…, source is ${actual.slice(0, 12)}…). The published Framer ` +
          `component is describing an older version of the docs — ${REGENERATE}.`,
      ).toBe(actual);
    });
  },
);

describe("transformMediaToClasses", () => {
  it("turns every max-width rule into a rule scoped by the breakpoint class", () => {
    const BP: Record<number, string> = { 1024: "cn-tablet", 768: "cn-mobile", 480: "cn-small" };
    const sel = fc.stringMatching(/^[.#]?[a-z][a-z0-9-]{0,8}$/);
    const rule = fc.record({
      sels: fc.array(fc.oneof(sel, fc.constant(":root")), { minLength: 1, maxLength: 3 }),
      prop: fc.stringMatching(/^[a-z-]{1,8}: [a-z0-9]{1,6};$/),
    });
    fc.assert(
      fc.property(
        fc.constantFrom(1024, 768, 480, 600),
        fc.array(rule, { minLength: 1, maxLength: 4 }),
        (size, rules) => {
          const cls = BP[size] ?? `cn-bp${size}`;
          const css = `@media (max-width: ${size}px) {\n${rules
            .map((r) => `  ${r.sels.join(", ")} {\n    ${r.prop}\n  }`)
            .join("\n")}\n}`;
          const expected = rules.map(
            (r) =>
              `${r.sels.map((s) => (s === ":root" ? `.${cls}` : `.${cls} ${s}`)).join(", ")} { ${r.prop} }`,
          );
          expect(transformMediaToClasses(css)).toBe(`\n      ${expected.join("\n      ")}`);
        },
      ),
    );
  });
});
