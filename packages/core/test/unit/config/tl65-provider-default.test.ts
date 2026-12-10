// Ported from tests/unit/test_tl65_provider_default.py @ continuum 2.1.0 (fa2f7de)
//
// TL-65: the default model is provider-aware, memory and summarisation inherit it, explicit settings
// win. Model names are generated; `_settings` builds Settings from an empty env plus init values,
// as the Python helper scrubs the resolver env vars.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _resolveDefaultModel, Settings, type SettingsValues } from "../../../src/index.js";

const model = fc.stringMatching(/^[a-z][a-z0-9./-]{0,20}$/);
const flags = fc.record({
  hasOpenai: fc.boolean(),
  hasAnthropic: fc.boolean(),
  hasGemini: fc.boolean(),
});
const key = fc.string({ minLength: 1 });

function _settings(overrides: Partial<SettingsValues> = {}): Settings {
  return new Settings(
    { openaiApiKey: null, anthropicApiKey: null, geminiApiKey: null, ...overrides },
    { env: () => undefined },
  );
}

const resolve = (
  explicit: string | null,
  f: { hasOpenai: boolean; hasAnthropic: boolean; hasGemini: boolean },
  anthropicModel: string,
  geminiModel: string,
) => _resolveDefaultModel(explicit, { ...f, anthropicModel, geminiModel });

describe("TestResolveDefaultModel", () => {
  it("test_openai_key_keeps_gpt4o_mini", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), model, model, (a, g, am, gm) => {
        expect(resolve(null, { hasOpenai: true, hasAnthropic: a, hasGemini: g }, am, gm)).toBe(
          "gpt-4o-mini",
        );
      }),
    );
  });

  it("test_anthropic_only_uses_anthropic_default", () => {
    fc.assert(
      fc.property(model, model, (am, gm) => {
        expect(
          resolve(null, { hasOpenai: false, hasAnthropic: true, hasGemini: false }, am, gm),
        ).toBe(am);
      }),
    );
  });

  it("test_gemini_only_uses_gemini_default", () => {
    fc.assert(
      fc.property(model, model, (am, gm) => {
        expect(
          resolve(null, { hasOpenai: false, hasAnthropic: false, hasGemini: true }, am, gm),
        ).toBe(gm);
      }),
    );
  });

  it("test_nothing_configured_falls_back_to_gpt4o_mini", () => {
    fc.assert(
      fc.property(model, model, (am, gm) => {
        expect(
          resolve(null, { hasOpenai: false, hasAnthropic: false, hasGemini: false }, am, gm),
        ).toBe("gpt-4o-mini");
      }),
    );
  });

  it("test_explicit_always_wins", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), flags, model, model, (explicit, f, am, gm) => {
        expect(resolve(explicit, f, am, gm)).toBe(explicit);
      }),
    );
  });

  it("test_openai_preferred_when_multiple_keys", () => {
    fc.assert(
      fc.property(model, model, (am, gm) => {
        expect(
          resolve(null, { hasOpenai: true, hasAnthropic: true, hasGemini: true }, am, gm),
        ).toBe("gpt-4o-mini");
      }),
    );
  });
});

describe("TestSettingsProviderAwareDefaults", () => {
  it("test_anthropic_only", () => {
    fc.assert(
      fc.property(key, (k) => {
        expect(_settings({ anthropicApiKey: k }).defaultLlmModel).toBe("claude-haiku-4-5");
      }),
    );
  });

  it("test_gemini_only", () => {
    fc.assert(
      fc.property(key, (k) => {
        expect(_settings({ geminiApiKey: k }).defaultLlmModel).toBe("gemini/gemini-2.5-flash");
      }),
    );
  });

  it("test_openai_unchanged", () => {
    fc.assert(
      fc.property(key, fc.option(key, { nil: null }), (k, other) => {
        expect(_settings({ openaiApiKey: k, anthropicApiKey: other }).defaultLlmModel).toBe(
          "gpt-4o-mini",
        );
      }),
    );
  });

  it("test_none_configured_falls_back", () => {
    expect(_settings().defaultLlmModel).toBe("gpt-4o-mini");
  });

  it("test_explicit_model_preserved", () => {
    fc.assert(
      fc.property(key, model, (k, m) => {
        expect(_settings({ anthropicApiKey: k, defaultLlmModel: m }).defaultLlmModel).toBe(m);
      }),
    );
  });

  it("test_memory_and_summarization_inherit", () => {
    fc.assert(
      fc.property(key, model, (k, am) => {
        const s = _settings({ anthropicApiKey: k, anthropicDefaultModel: am });
        expect(s.memoryLlmModel).toBe(am);
        expect(s.contextSummarizationModel).toBe(am);
      }),
    );
  });

  it("test_explicit_memory_model_preserved", () => {
    fc.assert(
      fc.property(key, model, (k, mem) => {
        const s = _settings({ anthropicApiKey: k, memoryLlmModel: mem });
        expect(s.memoryLlmModel).toBe(mem);
        // summarization still inherits the resolved default
        expect(s.contextSummarizationModel).toBe("claude-haiku-4-5");
      }),
    );
  });

  it("test_per_provider_default_is_overridable", () => {
    fc.assert(
      fc.property(key, model, (k, am) => {
        expect(_settings({ anthropicApiKey: k, anthropicDefaultModel: am }).defaultLlmModel).toBe(
          am,
        );
      }),
    );
  });
});
