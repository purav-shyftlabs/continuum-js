// Ported from tests/unit/test_user_id_prompt_injection.py @ continuum 2.1.0 (fa2f7de)
// TestVerdict Q3 (by design, not a bug): `{user_id}` is a documented template slot read from the
// run context, and the protection is a trusted id source, not sanitization in base.ts. Python reads
// agent/base.py and message_builder.py with inspect.getsource; this reads base.ts and
// message-builder.ts. Q1/Q2 are ported in @shyftlabs/continuum-core.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = (rel: string) => readFileSync(new URL(`../../src/${rel}`, import.meta.url), "utf8");

describe("TestVerdict", () => {
  it("test_Q3_by_design_not_a_bug", () => {
    const base = src("base.ts");
    expect(base).toContain("`user_id`"); // documented as a template slot
    expect(base).toContain("user_id: ctx?.userId"); // read from the RunContext
    expect(src("execution/message-builder.ts")).toContain("sanitizeUserInput"); // message path
    expect(base.split("sanitizeUserInput").length - 1).toBe(0);
  });
});
