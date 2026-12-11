// Ported from tests/unit/llm/test_provider_native_schema.py @ continuum 2.1.0 (fa2f7de)
//
// The OpenAI and Gemini parts: Gemini forwards the json_schema response_format as-is, and each
// provider declares whether it can enforce a schema. The Anthropic classes port with 03-WP5 and the
// executor end-to-end class with 01-WP5.
import {
  BaseProvider,
  defineOutputSchema,
  LLMConfig,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GeminiProvider, OpenAIProvider } from "../../src/index.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const SCHEMA_FORMAT = toOpenaiResponseFormat(Review);
const gemini = () => new GeminiProvider({ apiKey: "sk-test" });
const MODEL = "gemini/gemini-2.5-flash";

describe("TestGeminiForwardsTheSchema", () => {
  it("test_json_schema_reaches_the_request", () => {
    const kwargs = gemini().buildKwargs(
      new LLMConfig({ model: MODEL, responseFormat: SCHEMA_FORMAT }),
      null,
      null,
    );
    expect(kwargs.response_format).toEqual(SCHEMA_FORMAT);
  });

  it("test_json_mode_still_maps_to_json_object", () => {
    const kwargs = gemini().buildKwargs(
      new LLMConfig({ model: MODEL, jsonMode: true }),
      null,
      null,
    );
    expect(kwargs.response_format).toEqual({ type: "json_object" });
  });

  it("test_schema_wins_over_bare_json_mode", () => {
    const cfg = new LLMConfig({ model: MODEL, jsonMode: true, responseFormat: SCHEMA_FORMAT });
    expect(gemini().buildKwargs(cfg, null, null).response_format).toEqual(SCHEMA_FORMAT);
  });

  it("test_nothing_sent_when_no_format_requested", () => {
    expect(gemini().buildKwargs(new LLMConfig({ model: MODEL }), null, null)).not.toHaveProperty(
      "response_format",
    );
  });
});

describe("TestProvidersDeclareTheirCapability", () => {
  it("test_gemini_can_enforce_a_schema", () => {
    expect(gemini().supportsNativeSchema()).toBe(true);
  });

  it("test_openai_can_enforce_a_schema", () => {
    expect(new OpenAIProvider({ apiKey: "sk-test" }).supportsNativeSchema()).toBe(true);
  });

  it("test_the_base_default_is_no", () => {
    expect(BaseProvider.supportsNativeSchema()).toBe(false);
  });
});
