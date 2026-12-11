// Ported from tests/unit/llm/test_provider_extra_body.py @ continuum 2.1.0 (fa2f7de)
//
// `extra_body` must reach every provider that can carry it, as a deep copy (one LLMConfig serves
// many calls). Asserted on the kwargs handed to the SDK. Extra-body dicts are generated.
import { LLMConfig, type LLMConfigInit } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GeminiProvider, OpenAIProvider } from "../../src/index.js";

const SAFETY = {
  safety_settings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" }],
};

const kwargs = (provider: GeminiProvider | OpenAIProvider, init: LLMConfigInit = {}) =>
  provider.buildKwargs(new LLMConfig({ model: "gemini-2.5-flash", ...init }), null, null);

const gemini = () => new GeminiProvider({ apiKey: "sk-test" });
const openai = () => new OpenAIProvider({ apiKey: "sk-test" });

// JSON-shaped dicts with at least one nested object to mutate.
const extraBody = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 8 }).filter((k) => k !== "__proto__"),
  fc.jsonValue({ maxDepth: 3 }),
  { maxKeys: 4 },
);

describe("TestGeminiForwardsExtraBody", () => {
  it("test_it_reaches_the_request", () => {
    expect(kwargs(gemini(), { extraBody: SAFETY }).extra_body).toEqual(SAFETY);
    fc.assert(
      fc.property(extraBody, (body) => {
        expect(kwargs(gemini(), { extraBody: body }).extra_body).toEqual(body);
      }),
      { numRuns: 30 },
    );
  });

  it("test_absent_when_unset", () => {
    expect(kwargs(gemini())).not.toHaveProperty("extra_body");
  });

  it("test_an_empty_dict_is_still_forwarded", () => {
    expect(kwargs(gemini(), { extraBody: {} }).extra_body).toEqual({});
  });

  it("test_the_caller_s_dict_is_not_shared_with_the_sdk", () => {
    const original = { safety_settings: [{ threshold: "BLOCK_ONLY_HIGH" }] };
    const sent = kwargs(gemini(), { extraBody: original }).extra_body as typeof original;
    (sent.safety_settings[0] as { threshold: string }).threshold = "BLOCK_NONE";
    expect(original.safety_settings[0]?.threshold).toBe("BLOCK_ONLY_HIGH");
  });
});

describe("TestTheTwoProvidersAgree", () => {
  it("test_both_forward_it", () => {
    fc.assert(
      fc.property(
        fc.constant(SAFETY).chain((s) => fc.oneof(fc.constant(s), extraBody)),
        (body) => {
          expect(kwargs(gemini(), { extraBody: body }).extra_body).toEqual(body);
          expect(kwargs(openai(), { extraBody: body }).extra_body).toEqual(body);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("test_both_omit_it_when_unset", () => {
    expect(kwargs(gemini())).not.toHaveProperty("extra_body");
    expect(kwargs(openai())).not.toHaveProperty("extra_body");
  });

  it("test_neither_hands_the_sdk_the_config_s_own_dict", () => {
    for (const provider of [gemini(), openai()]) {
      const original = { safety_settings: [{ threshold: "BLOCK_ONLY_HIGH" }] };
      const config = new LLMConfig({ model: "gemini-2.5-flash", extraBody: original });
      const sent = provider.buildKwargs(config, null, null).extra_body as typeof original;
      (sent.safety_settings[0] as { threshold: string }).threshold = "BLOCK_NONE";
      expect(original.safety_settings[0]?.threshold).toBe("BLOCK_ONLY_HIGH");
      expect((config.extraBody as typeof original).safety_settings[0]?.threshold).toBe(
        "BLOCK_ONLY_HIGH",
      );
    }
  });
});
