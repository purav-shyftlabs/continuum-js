// Ported from tests/unit/test_memory_adversarial.py @ continuum 2.1.0 (fa2f7de)
// TestReviewedRowIsRenderedAsClean: the read path keys off the provenance label only, so a row a
// reviewer cleared renders in the plain profile block. Row text and reviewer are generated.
import { REVIEWED_KEY } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderMemoryContext } from "../../../src/execution/message-builder.js";
import { runs, words } from "./fakes.js";

describe("TestReviewedRowIsRenderedAsClean", () => {
  it("test_reviewed_row_is_not_fenced", () => {
    fc.assert(
      fc.property(words, words, (text, by) => {
        const out = renderMemoryContext([
          { memory: text, metadata: { [REVIEWED_KEY]: { by, at: "now", cleared: ["external"] } } },
        ]);
        expect(out).not.toContain("<recalled_memory");
        expect(out).toContain(text);
      }),
      runs,
    );
  });
});
