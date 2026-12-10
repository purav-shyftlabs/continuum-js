// Ported from tests/unit/test_message_builder_refactor.py @ continuum 2.1.0 (fa2f7de)
// TestCatalogueInsertPosition: the executor places the cache-marked tool catalogue at the index the
// builder recorded for the first volatile block, else after the leading run of system messages; a
// malformed index falls back rather than throwing. Message lists and indexes are generated (the
// other classes of this file are in message-builder-refactor.test.ts).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { catalogueInsertIndex } from "../../../src/index.js";
import { runs, words } from "./executor-fakes.js";

type Msg = { role: string; content: string };

/** A leading run of system messages (length `s`) followed by non-system messages. */
const conversation = fc
  .tuple(
    fc.array(words, { minLength: 1, maxLength: 5 }),
    fc.array(fc.tuple(fc.constantFrom("user", "assistant", "tool"), words), { maxLength: 4 }),
    fc.array(words, { maxLength: 2 }),
  )
  .map(([sys, rest, trailingSys]) => {
    const msgs: Msg[] = sys.map((content) => ({ role: "system", content }));
    const tail: Msg[] = rest.map(([role, content]) => ({ role, content }));
    // A system message after the first non-system one does not extend the leading run.
    if (tail.length > 0) tail.push(...trailingSys.map((content) => ({ role: "system", content })));
    return { msgs: [...msgs, ...tail], systemRun: sys.length };
  });

describe("TestCatalogueInsertPosition", () => {
  it("test_honours_a_recorded_breakpoint", () => {
    fc.assert(
      fc.property(conversation, fc.nat(), ({ msgs }, n) => {
        const bp = n % (msgs.length + 1);
        expect(catalogueInsertIndex(msgs, bp)).toBe(bp);
      }),
      runs,
    );
  });

  it("test_falls_back_to_the_end_of_the_system_run", () => {
    fc.assert(
      fc.property(conversation, ({ msgs, systemRun }) => {
        expect(catalogueInsertIndex(msgs, null)).toBe(systemRun);
        expect(catalogueInsertIndex(msgs, undefined)).toBe(systemRun);
      }),
      runs,
    );
  });

  it("test_a_nonsense_index_falls_back_rather_than_crashing", () => {
    const bad = fc.oneof(
      fc.integer({ max: -1 }),
      fc.integer({ min: 100 }),
      fc.string(),
      fc.double({ noInteger: true }),
      fc.boolean(),
    );
    fc.assert(
      fc.property(conversation, bad, ({ msgs, systemRun }, b) => {
        expect(catalogueInsertIndex(msgs, b)).toBe(systemRun);
      }),
      runs,
    );
  });

  it("test_catalogue_lands_before_the_volatile_block", () => {
    fc.assert(
      fc.property(conversation, fc.nat(), ({ msgs, systemRun }, n) => {
        const bp = n % systemRun; // a volatile block inside the system run
        const at = catalogueInsertIndex(msgs, bp);
        const marker = { role: "system", content: "TOOL CATALOGUE" };
        const out = [...msgs.slice(0, at), marker, ...msgs.slice(at)];
        const cat = out.indexOf(marker);
        // The marker precedes the volatile block; everything stable stays in the prefix.
        expect(out[cat + 1]).toBe(msgs[bp]);
        expect(out.slice(0, cat)).toEqual(msgs.slice(0, bp));
      }),
      runs,
    );
  });
});
