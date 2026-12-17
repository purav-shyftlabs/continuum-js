// Ported from tests/unit/llm/test_provider_registry.py @ continuum 2.1.0 (fa2f7de)
//
// Provider registry: the routing algorithm (prefix match, longest wins, default, gateway
// short-circuit), the built-in factories and the extension API. The Anthropic halves
// (test_anthropic_client_receives_max_retries, the AnthropicProvider binding) port with 03-WP5.
// Routing cases from Python are kept; generated model names check the invariants on top.
import type { Settings } from "@shyftlabs/continuum-core";
import {
  BaseProvider,
  getProvider,
  LLMAuthenticationError,
  LLMConfig,
  type LLMResponse,
  type ProviderFactory,
  registerDefaultProvider,
  registerProvider,
  __registryForTests as registry,
  type StreamChunk,
} from "@shyftlabs/continuum-llm";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GatewayProvider,
  GeminiProvider,
  makeGemini,
  makeOpenai,
  OpenAIProvider,
} from "../../src/index.js";
import "../../src/register.js";
import { openaiSdk } from "../../src/sdk.js";

// The SDK copy the providers load, so their instanceof checks see these errors as the SDK's own.
const OpenAI = openaiSdk();

/** A do-nothing provider tagged with which registration produced it. */
class Sentinel extends BaseProvider {
  constructor(readonly tag: string) {
    super();
  }
  acomplete(): Promise<LLMResponse> {
    throw new Error("unused");
  }
  async *astream(): AsyncGenerator<StreamChunk> {}
}

const tagFactory =
  (tag: string): ProviderFactory =>
  () =>
    new Sentinel(tag);
const tagOf = (model: string): string => (getProvider(new LLMConfig({ model })) as Sentinel).tag;

const S = {
  geminiApiKey: "test",
  anthropicApiKey: "test",
  openaiApiKey: "test",
  openaiOrganization: null,
} as unknown as Settings;

let restore: () => void;
beforeEach(() => {
  restore = registry.snapshot();
  // Isolate every test from an ambient SMART_GATEWAY_URL (e.g. from the developer's .env).
  overrideSettings({ smartGatewayUrl: null });
});
afterEach(() => restore());

function gatewaySettings(mode = "modest"): void {
  overrideSettings({
    smartGatewayUrl: "https://gw.example/v1",
    smartGatewayApiKey: "k",
    smartGatewayDefaultMode: mode,
  });
}

describe("TestRoutingAlgorithm", () => {
  beforeEach(() => {
    registry.providers.clear();
    registerProvider("gemini/", tagFactory("gemini"));
    registerProvider("google/", tagFactory("gemini"));
    registerProvider("claude/", tagFactory("anthropic"));
    registerProvider("anthropic/", tagFactory("anthropic"));
    registerProvider("claude-", tagFactory("anthropic"));
    registerDefaultProvider(tagFactory("openai"));
  });

  it.each([
    ["gpt-4o-mini", "openai"],
    ["openai/gpt-4o", "openai"],
    ["azure/my-deployment", "openai"],
    ["unknown-model-xyz", "openai"],
    ["claude-haiku-4-5-20251001", "anthropic"],
    ["claude/opus", "anthropic"],
    ["anthropic/claude-3", "anthropic"],
    ["gemini/gemini-2.5-flash", "gemini"],
    ["google/gemini-pro", "gemini"],
    ["GEMINI/UPPERCASE", "gemini"],
  ])("test_model_routes_to_expected_provider[%s-%s]", (model, expected) => {
    expect(tagOf(model)).toBe(expected);
  });

  it("test_longest_prefix_wins", () => {
    registerProvider("claude-3-5/", tagFactory("specific"));
    expect(tagOf("claude-3-5/sonnet")).toBe("specific");
  });

  it("routes any casing of a registered prefix to the longest match, else the default", () => {
    const prefix = fc.stringMatching(/^[a-z]{1,4}[/-]$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(prefix, { maxLength: 4 }),
        fc.string({ maxLength: 8 }),
        (ps, tail) => {
          registry.providers.clear();
          for (const p of ps) registerProvider(p.toUpperCase(), tagFactory(p));
          const candidates = ps.flatMap((p) => [p + tail, (p + tail).toUpperCase()]);
          for (const model of [...candidates, `zz${tail}`]) {
            const lower = model.toLowerCase();
            const best = ps
              .filter((p) => lower.startsWith(p))
              .sort((a, b) => b.length - a.length)[0];
            expect(tagOf(model)).toBe(best ?? "openai");
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("TestGatewayShortCircuit", () => {
  it("test_gateway_url_overrides_registry", () => {
    registry.providers.clear();
    registerProvider("gpt-", tagFactory("openai"));
    registerDefaultProvider(tagFactory("openai"));
    gatewaySettings("balanced");
    expect(getProvider(new LLMConfig({ model: "gpt-4o-mini" }))).toBeInstanceOf(GatewayProvider);
  });

  it("test_shadowed_custom_registration_warns_once", () => {
    registerProvider("myco/", tagFactory("myco"));
    gatewaySettings();
    registry.gatewayShadowWarned = false;
    const logs = captureLogs({ logger: "continuum.llm.providers" });
    const bypassed = () => logs.records.filter((r) => r.getMessage().includes("bypassed"));

    getProvider(new LLMConfig({ model: "myco/super-model" }));
    const first = bypassed();
    logs.records.length = 0;
    getProvider(new LLMConfig({ model: "myco/super-model" }));

    expect(first.length).toBeGreaterThan(0);
    expect(first[0]?.getMessage()).toContain("['myco/']");
    expect(bypassed()).toEqual([]);
    expect(registry.gatewayShadowWarned).toBe(true);
  });

  it("test_no_shadow_warning_without_custom_registrations", () => {
    gatewaySettings();
    registry.gatewayShadowWarned = false;
    const logs = captureLogs({ logger: "continuum.llm.providers" });
    getProvider(new LLMConfig({ model: "gpt-4o-mini" }));
    expect(logs.records.filter((r) => r.getMessage().includes("bypassed"))).toEqual([]);
  });
});

describe("TestGatewayModelFidelity", () => {
  const gw = (mode = "modest") =>
    new GatewayProvider({ gatewayUrl: "https://gw.example/v1", apiKey: "k", routerMode: mode });

  it("test_auto_tier_passes_through", () => {
    fc.assert(
      fc.property(fc.string(), (tier) => {
        expect(gw().normalizeModel(`auto/${tier}`)).toBe(`auto/${tier}`);
      }),
      { numRuns: 50 },
    );
  });

  it("test_provider_qualified_model_passes_through_verbatim", () => {
    expect(gw().normalizeModel("anthropic/claude-opus-4-8")).toBe("anthropic/claude-opus-4-8");
    expect(gw().normalizeModel("google/gemini-2.5-flash")).toBe("google/gemini-2.5-flash");
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(gw().normalizeModel(`${a}/${b}`)).toBe(`${a}/${b}`);
      }),
      { numRuns: 50 },
    );
  });

  it("test_bare_model_is_tier_routed_with_warning", () => {
    GatewayProvider.warnedModels.delete("gpt-4o-mini");
    const provider = gw("modest");
    const logs = captureLogs({ logger: "continuum.llm.providers.gateway_provider" });
    const replacing = () =>
      logs.records.filter((r) => r.getMessage().includes("replacing requested model"));

    expect(provider.normalizeModel("gpt-4o-mini")).toBe("auto/mid");
    const first = replacing();
    logs.records.length = 0;
    expect(provider.normalizeModel("gpt-4o-mini")).toBe("auto/mid");

    expect(first.length).toBeGreaterThan(0);
    expect(replacing()).toEqual([]);
    expect(GatewayProvider.warnedModels.has("gpt-4o-mini")).toBe(true);
  });

  it("test_gateway_errors_attributed_to_gateway_not_openai", () => {
    const err = new OpenAI.AuthenticationError(401, undefined, "Incorrect API key", {});
    const raised = gw().handleException(err, "anthropic/claude-opus-4-8");
    expect(raised).toBeInstanceOf(LLMAuthenticationError);
    expect((raised as LLMAuthenticationError).provider).toBe("gateway");
    expect((raised as LLMAuthenticationError).context.gateway_url).toBe("https://gw.example/v1");
  });

  it("test_plain_openai_errors_still_attributed_to_openai", () => {
    const err = new OpenAI.AuthenticationError(401, undefined, "Incorrect API key", {});
    const raised = new OpenAIProvider({ apiKey: "k" }).handleException(err, "gpt-4o-mini");
    expect(raised).toBeInstanceOf(LLMAuthenticationError);
    expect((raised as LLMAuthenticationError).provider).toBe("openai");
    expect((raised as LLMAuthenticationError).context).not.toHaveProperty("gateway_url");
  });
});

describe("TestBuiltinFactoryBindings", () => {
  it("test_builtin_prefixes_registered", () => {
    // The claude/, anthropic/ and claude- prefixes come from @shyftlabs/continuum-llm-anthropic (03-WP5).
    for (const prefix of ["gemini/", "google/"]) {
      expect(registry.providers.has(prefix)).toBe(true);
      expect(registry.builtinPrefixes.has(prefix)).toBe(true);
    }
    expect(registry.defaultFactory).not.toBeNull();
  });

  it("test_factories_construct_expected_classes", () => {
    const cfg = new LLMConfig({ model: "x" });
    expect(makeGemini(cfg, S)).toBeInstanceOf(GeminiProvider);
    expect(makeOpenai(cfg, S)).toBeInstanceOf(OpenAIProvider);
  });
});

describe("TestMaxRetriesWiring", () => {
  const retries = fc.integer({ min: 0, max: 10 });

  it("test_openai_client_receives_max_retries", () => {
    fc.assert(
      fc.property(retries, (n) => {
        const p = makeOpenai(new LLMConfig({ model: "gpt-4o-mini", maxRetries: n }), S);
        expect((p as OpenAIProvider).client.maxRetries).toBe(n);
      }),
      { numRuns: 20 },
    );
  });

  it("test_gemini_client_receives_max_retries", () => {
    fc.assert(
      fc.property(retries, (n) => {
        const p = makeGemini(new LLMConfig({ model: "gemini/gemini-2.5-flash", maxRetries: n }), S);
        expect((p as GeminiProvider).client.maxRetries).toBe(n);
      }),
      { numRuns: 20 },
    );
  });

  it("test_gateway_client_receives_max_retries", () => {
    gatewaySettings();
    const p = getProvider(new LLMConfig({ model: "gpt-4o-mini", maxRetries: 0 }));
    expect((p as GatewayProvider).client.maxRetries).toBe(0);
  });

  it("test_zero_retries_gives_single_attempt", () => {
    const p = makeOpenai(new LLMConfig({ model: "gpt-4o-mini", maxRetries: 0 }), S);
    expect((p as OpenAIProvider).client.maxRetries).toBe(0);
  });
});

describe("TestExtensionAPI", () => {
  it("test_register_new_provider", () => {
    registerProvider("myco/", tagFactory("myco"));
    expect(tagOf("myco/super-model")).toBe("myco");
  });

  it("test_reregister_overrides_builtin", () => {
    registerProvider("gemini/", tagFactory("my-gemini"));
    expect(tagOf("gemini/gemini-2.5-flash")).toBe("my-gemini");
  });
});

describe("TestTemperatureOmission", () => {
  it.each([
    ["continuum.llm.providers.gemini_provider.GeminiProvider", "gemini/gemini-2.5-flash"],
    ["continuum.llm.providers.openai_provider.OpenAIProvider", "gpt-4o-mini"],
  ])("test_temperature_omitted_when_none[%s-%s]", (path, model) => {
    const provider = path.endsWith("GeminiProvider")
      ? new GeminiProvider({ apiKey: "test-key" })
      : new OpenAIProvider({ apiKey: "test-key" });
    const omitted = provider.buildKwargs(new LLMConfig({ model, temperature: null }), null, null);
    expect(omitted).not.toHaveProperty("temperature");
    fc.assert(
      fc.property(fc.double({ min: 0, max: 2, noNaN: true }), (t) => {
        const present = provider.buildKwargs(new LLMConfig({ model, temperature: t }), null, null);
        expect(present.temperature).toBe(t);
      }),
      { numRuns: 30 },
    );
  });
});
