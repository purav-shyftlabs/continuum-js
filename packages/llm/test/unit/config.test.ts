// Ported from tests/unit/llm/test_config.py @ continuum 2.1.0 (fa2f7de)
//
// LLMConfig defaults, response_format normalisation and the legacy enableJsonMode / jsonSchema path.
// Python's MagicMock agents are plain objects; `pytest.deprecated_call()` is a process.emitWarning
// spy. Values are generated where the test is about passing them through.
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  __resetDeprecationWarningForTests,
  defineOutputSchema,
  LLMConfig,
  type LLMConfigAgent,
  outputJsonSchema,
} from "../../src/index.js";

/** An agent using the deprecated enableJsonMode / jsonSchema pair. */
function legacyJsonAgent(jsonSchema: LLMConfigAgent["jsonSchema"]): LLMConfigAgent {
  return {
    model: "gpt-4",
    temperature: 0.7,
    maxTokens: 4096,
    gatewayMode: null,
    extraBody: null,
    enableJsonMode: true,
    jsonSchema,
  };
}

function deprecations() {
  return vi.spyOn(process, "emitWarning").mockImplementation(() => {});
}

const MyModel = defineOutputSchema("MyModel", z.object({ name: z.string() }));
const text = fc.string({ maxLength: 16 });
const prob = fc.double({ min: 0, max: 1, noNaN: true });

describe("test_config", () => {
  beforeEach(() => __resetDeprecationWarningForTests());

  describe("TestLLMConfig", () => {
    it("test_config_defaults", () => {
      const c = new LLMConfig();
      expect(c.temperature).toBe(0.7);
      expect(c.maxRetries).toBe(3);
      expect(c.jsonMode).toBe(false);
      expect(c.model).toBe(settings.defaultLlmModel);
      expect(c.maxTokens).toBe(settings.defaultLlmMaxTokens);
      expect(c.timeout).toBe(settings.llmRequestTimeout);
      expect(c.fallbackModels).toEqual(
        settings.fallbackLlmModel ? [settings.fallbackLlmModel] : [],
      );
      expect(c.metadata).toEqual({});
    });

    it("test_config_temperature_none_is_preserved", () => {
      // null means "omit the parameter"; storing 0.0 or a default here would send it after all.
      expect(new LLMConfig({ model: "gpt-4", temperature: null }).temperature).toBeNull();
      expect(new LLMConfig({ maxTokens: null }).maxTokens).toBeNull();
    });

    it("test_config_with_fallbacks", () => {
      fc.assert(
        fc.property(fc.array(text), fc.boolean(), (models, enabled) => {
          const c = new LLMConfig({ fallbackModels: models, enableFallback: enabled });
          expect(c.fallbackModels).toEqual(models);
          expect(c.enableFallback).toBe(enabled);
        }),
      );
    });

    it("test_config_json_mode", () => {
      const c = new LLMConfig({ jsonMode: true });
      expect(c.jsonMode).toBe(true);
      expect(c.responseFormat).toBeNull();
    });

    it("test_config_response_format_dict", () => {
      fc.assert(
        fc.property(text, (name) => {
          const rf = { type: "json_schema", json_schema: { name } };
          expect(new LLMConfig({ responseFormat: rf }).responseFormat).toEqual(rf);
        }),
      );
    });

    it("test_config_response_format_pydantic_is_normalized", () => {
      // A schema object handed to the OpenAI SDK as-is is rejected; it becomes the json_schema dict.
      const c = new LLMConfig({ responseFormat: MyModel });
      expect(c.responseFormat).toEqual({
        type: "json_schema",
        json_schema: { name: "MyModel", schema: outputJsonSchema(MyModel) },
      });
      expect(
        (c.responseFormat as { json_schema: { schema: { properties: object } } }).json_schema.schema
          .properties,
      ).toHaveProperty("name");
    });

    it("test_config_with_overrides", () => {
      fc.assert(
        fc.property(text, text, prob, fc.dictionary(text, text), (m1, m2, t, meta) => {
          const c = new LLMConfig({ model: m1, metadata: meta });
          const c2 = c.withOverrides({ model: m2, temperature: t });
          expect(c2.model).toBe(m2);
          expect(c2.temperature).toBe(t);
          expect(c.model).toBe(m1);
          expect(c2.metadata).toEqual(meta);
          expect(c2.metadata).not.toBe(c.metadata); // model_dump copies
        }),
      );
    });

    it("test_config_optional_params", () => {
      fc.assert(
        fc.property(
          prob,
          prob,
          prob,
          fc.array(text),
          fc.integer(),
          text,
          (topP, fp, pp, stop, seed, user) => {
            const c = new LLMConfig({
              topP,
              frequencyPenalty: fp,
              presencePenalty: pp,
              stop,
              seed,
              user,
            });
            expect([c.topP, c.frequencyPenalty, c.presencePenalty, c.stop, c.seed, c.user]).toEqual(
              [topP, fp, pp, stop, seed, user],
            );
          },
        ),
      );
    });

    it("test_config_custom_provider", () => {
      fc.assert(
        fc.property(text, text, text, text, (apiBase, apiKey, apiVersion, provider) => {
          const c = new LLMConfig({ apiBase, apiKey, apiVersion, customLlmProvider: provider });
          expect([c.apiBase, c.apiKey, c.apiVersion, c.customLlmProvider]).toEqual([
            apiBase,
            apiKey,
            apiVersion,
            provider,
          ]);
        }),
      );
    });

    it("test_config_cache_settings", () => {
      fc.assert(
        fc.property(fc.nat(), (ttl) => {
          const c = new LLMConfig({ cache: true, cacheTtl: ttl });
          expect(c.cache).toBe(true);
          expect(c.cacheTtl).toBe(ttl);
        }),
      );
    });

    it("test_config_from_agent_config", () => {
      fc.assert(
        fc.property(text, prob, fc.nat(), (model, temperature, maxTokens) => {
          const c = LLMConfig.fromAgentConfig({
            model,
            temperature,
            maxTokens,
            gatewayMode: null,
            extraBody: null,
            enableJsonMode: false,
            jsonSchema: null,
          });
          expect([c.model, c.temperature, c.maxTokens]).toEqual([model, temperature, maxTokens]);
          expect(c.gatewayRouterMode).toBeNull();
          expect(c.jsonMode).toBe(false);
          expect(c.responseFormat).toBeNull();
        }),
      );
    });

    it("test_config_from_agent_config_json_mode", () => {
      const c = LLMConfig.fromAgentConfig(legacyJsonAgent(null));
      expect(c.jsonMode).toBe(true);
      expect(c.responseFormat).toBeNull();
    });

    it("test_config_from_agent_config_pydantic_schema", () => {
      const warn = deprecations();
      const c = LLMConfig.fromAgentConfig(legacyJsonAgent(MyModel));
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("deprecated"),
        "DeprecationWarning",
      );
      expect(c.responseFormat).toEqual({
        type: "json_schema",
        json_schema: { name: "MyModel", schema: outputJsonSchema(MyModel) },
      });
      expect(c.jsonMode).toBe(false);
    });

    it("test_config_from_agent_config_dict_schema", () => {
      // `strict` belongs inside the json_schema block; at the top level OpenAI rejects the request.
      fc.assert(
        fc.property(text, fc.boolean(), (name, strict) => {
          __resetDeprecationWarningForTests();
          const warn = deprecations();
          const agent = {
            ...legacyJsonAgent({ name, schema: { type: "object" } }),
            jsonStrict: strict,
          };
          const c = LLMConfig.fromAgentConfig(agent);
          expect(warn).toHaveBeenCalledOnce();
          expect(c.responseFormat).toEqual({
            type: "json_schema",
            json_schema: { name, schema: { type: "object" }, strict },
          });
          warn.mockRestore();
        }),
      );
    });

    it("test_config_from_agent_config_bare_json_schema_is_wrapped", () => {
      fc.assert(
        fc.property(fc.option(text, { nil: undefined }), fc.boolean(), (title, strict) => {
          deprecations();
          const schema = {
            ...(title === undefined ? {} : { title }),
            type: "object",
            properties: {},
          };
          const agent = { ...legacyJsonAgent(schema), jsonStrict: strict };
          const block = LLMConfig.fromAgentConfig(agent).responseFormat?.json_schema as Record<
            string,
            unknown
          >;
          expect(block.name).toBe(title ?? "response");
          expect((block.schema as { type: string }).type).toBe("object");
          expect(block.strict).toBe(strict);
        }),
      );
    });

    it("test_legacy_json_mode_without_schema_does_not_warn", () => {
      // Bare json_object mode has no output_schema equivalent to point at.
      const warn = deprecations();
      const c = LLMConfig.fromAgentConfig(legacyJsonAgent(null));
      expect(warn).not.toHaveBeenCalled();
      expect(c.jsonMode).toBe(true);
    });

    it("test_config_metadata", () => {
      fc.assert(
        fc.property(fc.dictionary(text, text), (metadata) => {
          expect(new LLMConfig({ metadata }).metadata).toEqual(metadata);
        }),
      );
    });
  });
});
