// Ported from tests/unit/tools/test_tool_context_prompt_opt_out.py @ continuum 2.1.0 (fa2f7de)
// TestTheExecutorKnowsWhichNamespacesOptedOut ports with 04-WP4, TestThePromptHonoursTheFlag with 01-WP6.
import { describe, expect, it } from "vitest";
import { ToolContextState } from "../../src/index.js";

const CART = "tl:conv-4f1a";
const ORDER = "ord-7781";

function state(namespaces: Record<string, Record<string, string>>): ToolContextState {
  const s = new ToolContextState();
  for (const [namespace, variables] of Object.entries(namespaces)) {
    for (const [name, value] of Object.entries(variables)) s.set(namespace, name, value);
  }
  return s;
}

describe("TestTheStateRendersWithoutExcludedNamespaces", () => {
  it("test_an_excluded_namespace_is_left_out", () => {
    const s = state({ shop: { session_id: CART }, orders: { order_id: ORDER } });
    const text = s.toPromptContext(new Set(["shop"])) as string;
    expect(text).not.toContain(CART);
    expect(text).not.toContain("[shop]");
    expect(text).toContain(ORDER);
    expect(text).toContain("[orders]");
  });

  it("test_nothing_left_renders_nothing", () => {
    // Not a header with no values under it.
    const s = state({ shop: { session_id: CART } });
    expect(s.toPromptContext(new Set(["shop"]))).toBeNull();
  });

  it("test_no_exclusion_is_unchanged", () => {
    const s = state({ shop: { session_id: CART } });
    expect(s.toPromptContext()).toBe(s.toPromptContext([]));
  });
});
