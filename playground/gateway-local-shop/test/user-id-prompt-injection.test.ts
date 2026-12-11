// Ported from tests/unit/test_user_id_prompt_injection.py @ continuum 2.1.0 (fa2f7de)
// The CLI takes user_id from stdin; were {user_id} in the shop's instructions, that input would
// flow into the system prompt. The sibling test (format_map with no slot) is ported in
// packages/core/test/unit/user-id-prompt-injection.test.ts.
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.ts";

describe("TestLocalShopIsNotVulnerable", () => {
  it("test_local_shop_instructions_do_not_contain_user_id_slot", () => {
    expect(
      defaultConfig.systemInstructions,
      "CRITICAL: local-shop instructions contain {user_id}. CLI user input flows directly into the LLM system prompt.",
    ).not.toContain("{user_id}");
  });
});
