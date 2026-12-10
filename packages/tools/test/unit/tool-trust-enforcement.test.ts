// Ported from tests/unit/tools/test_tool_trust_enforcement.py @ continuum 2.1.0 (fa2f7de)
// TestLocalFunctionToolsAreOutsideTheTrustLayer (04-WP2); test_it_takes_no_trust_config is a
// py-only exception (the TS constructor type has no trust option). The gate classes port with
// 04-WP3 / 04-WP4.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { functionTool, MCPServerFunction } from "../../src/index.js";

describe("TestLocalFunctionToolsAreOutsideTheTrustLayer", () => {
  const server = () =>
    new MCPServerFunction("math", [
      functionTool(({ a, b }) => (a as number) + (b as number), {
        name: "add",
        description: "Add two integers.",
        schema: z.object({ a: z.number().int(), b: z.number().int() }),
      }),
    ]);

  it("test_listing_tools_is_never_gated", async () => {
    expect((await server().listTools()).map((t) => t.name)).toEqual(["add"]);
  });

  it("test_its_name_can_never_be_derived", () => {
    expect(server().nameIsDerived).toBe(false);
  });
});
