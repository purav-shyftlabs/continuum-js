// Ported from tests/unit/memory/test_intelligence_importance_tokens.py @ continuum 2.1.0 (fa2f7de)
// The three intelligence LLM calls are not starved of tokens: each cap defaults to null, which means
// the normal LLM default (settings.defaultLlmMaxTokens), and can still be set.
import { settings } from "@shyftlabs/continuum-core";
import type { LLMConfig } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { IntelligenceConfig, type IntelligenceConfigFields } from "../../../src/index.js";
import { runs } from "../client-helpers.js";
import { fakeLlm, intelClient, recordWrites } from "./intelligence-helpers.js";

type Fields = Partial<IntelligenceConfigFields>;
const cap = fc.integer({ min: 1, max: 200_000 });

const configOf = (llm: { chat: { mock: { calls: unknown[][] } } }): LLMConfig =>
  (llm.chat.mock.calls[0]?.[1] as { config: LLMConfig } | undefined)?.config as LLMConfig;

async function importanceTokens(config: Fields): Promise<number | null> {
  const llm = fakeLlm("high");
  expect(await intelClient(config)._scoreImportance("I was promoted to VP.", llm)).toBe(0.8);
  return configOf(llm).maxTokens;
}

async function profileTokens(config: Fields): Promise<number | null> {
  recordWrites(); // also skips the 1.5 s pause
  const client = intelClient(config);
  vi.spyOn(client, "getUserProfile").mockResolvedValue(null);
  const llm = fakeLlm("{}");
  await client._updateUserProfile("u1", "I work at Stripe.", llm);
  return configOf(llm).maxTokens;
}

async function entityTokens(config: Fields): Promise<number | null> {
  recordWrites();
  const llm = fakeLlm('{"entities": []}');
  await intelClient(config)._extractAndStoreEntities("Maria works at Stripe.", "u1", llm);
  return configOf(llm).maxTokens;
}

/** Under a generated settings.defaultLlmMaxTokens, an unset cap uses it. */
async function usesDefault(tokens: (c: Fields) => Promise<number | null>) {
  const saved = settings.defaultLlmMaxTokens;
  onTestFinished(() => {
    settings.defaultLlmMaxTokens = saved;
  });
  await fc.assert(
    fc.asyncProperty(cap, async (n) => {
      settings.defaultLlmMaxTokens = n;
      expect(await tokens({})).toBe(n);
    }),
    runs,
  );
}

async function canBeSet(
  key: keyof IntelligenceConfigFields,
  tokens: (c: Fields) => Promise<number | null>,
) {
  await fc.assert(
    fc.asyncProperty(cap, async (n) => {
      expect(await tokens({ [key]: n })).toBe(n);
    }),
    runs,
  );
}

// Whatever else is configured, the cap's default stays null.
function defaultIsNull(key: keyof IntelligenceConfigFields) {
  fc.assert(
    fc.property(fc.boolean(), fc.double({ min: 0, max: 1, noNaN: true }), (flag, t) => {
      const config = new IntelligenceConfig({ enable_scoring: flag, intelligence_temperature: t });
      expect(config[key]).toBeNull();
    }),
    runs,
  );
}

describe("test_intelligence_importance_tokens", () => {
  it("test_by_default_it_uses_the_normal_llm_default", () => usesDefault(importanceTokens));
  it("test_a_cap_can_still_be_set", () => canBeSet("importance_max_tokens", importanceTokens));
  it("test_the_default_is_none", () => defaultIsNull("importance_max_tokens"));
  it("test_the_profile_call_uses_the_normal_llm_default", () => usesDefault(profileTokens));
  it("test_the_profile_cap_can_still_be_set", () => canBeSet("profile_max_tokens", profileTokens));
  it("test_the_profile_cap_default_is_none", () => defaultIsNull("profile_max_tokens"));
  it("test_the_entity_call_uses_the_normal_llm_default", () => usesDefault(entityTokens));
  it("test_the_entity_cap_can_still_be_set", () => canBeSet("entity_max_tokens", entityTokens));
  it("test_the_entity_cap_default_is_none", () => defaultIsNull("entity_max_tokens"));
});
