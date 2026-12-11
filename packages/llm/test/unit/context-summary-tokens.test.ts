// Ported from tests/unit/llm/test_context_summary_tokens.py @ continuum 2.1.0 (fa2f7de)
//
// The context-summarization call's max_tokens defaults to DEFAULT_LLM_MAX_TOKENS (a reasoning model
// must not be starved by a small cap) and can still be set.
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { LLMConfig } from "../../src/config.js";
import { ProgressiveContextManager } from "../../src/context-management.js";
import { ContextManagementConfig } from "../../src/context-management-types.js";

async function maxTokens(init: Partial<ContextManagementConfig> = {}): Promise<number | null> {
  const chat = vi.fn(async (_m: unknown, _o: { config: LLMConfig }) => ({ content: "A summary." }));
  const cfg = new ContextManagementConfig(init);
  const manager = new ProgressiveContextManager({ config: cfg, llmClient: { chat } });
  const out = await manager.summarizeMessages(
    [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ],
    "gpt-4o-mini",
    cfg,
  );
  expect(String(out[0]?.content)).toContain("A summary.");
  expect(chat.mock.calls[0]?.[1]).toMatchObject({ autoSession: false });
  return chat.mock.calls[0]?.[1].config.maxTokens ?? null;
}

it("test_by_default_it_uses_the_normal_llm_default", async () => {
  expect(await maxTokens()).toBe(settings.defaultLlmMaxTokens);
});

it("test_a_cap_can_still_be_set", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 100_000 }), async (cap) => {
      expect(await maxTokens({ summarizationMaxTokens: cap })).toBe(cap);
    }),
    { numRuns: 20 },
  );
});

it("test_the_setting_is_serialised", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 100_000 }), (cap) => {
      const d = new ContextManagementConfig({ summarizationMaxTokens: cap }).toDict();
      expect(d.summarization_max_tokens).toBe(cap);
    }),
    { numRuns: 20 },
  );
  expect(new ContextManagementConfig().summarizationMaxTokens).toBeNull();
});
