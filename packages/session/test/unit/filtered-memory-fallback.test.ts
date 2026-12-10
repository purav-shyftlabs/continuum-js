// Ported from tests/unit/memory/test_filtered_memory.py @ continuum 2.1.0 (fa2f7de)
//
// The SessionClient's delete-after-write fallback keeps a write that bypassed the gate from being
// silent, so it is not dead code to be tidied away. The rest of the file is in memory-mem0.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("TestTheGateCannotBeBypassedByConstruction", () => {
  it("test_the_delete_fallback_is_still_wired", () => {
    const src = readFileSync(new URL("../../src/client-memory.ts", import.meta.url), "utf8");
    expect(src, "the post-write filter fallback is gone").toContain("preStoreFilter(factTexts)");
    expect(src, "the failed-delete report is gone").toContain("ok === false");
  });
});
