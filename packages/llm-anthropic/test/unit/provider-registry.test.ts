// Ported from tests/unit/llm/test_provider_registry.py @ continuum 2.1.0 (fa2f7de)
//
// The Anthropic halves of the provider registry tests: `@shyftlabs/continuum-llm-anthropic/register` adds the
// claude/, anthropic/ and claude- built-ins, the factory builds an AnthropicProvider, and
// config.maxRetries reaches the SDK client. The routing algorithm itself is tested in
// @shyftlabs/continuum-llm-openai.
import type { Settings } from "@shyftlabs/continuum-core";
import { getProvider, LLMConfig, __registryForTests as registry } from "@shyftlabs/continuum-llm";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AnthropicProvider, makeAnthropic } from "../../src/index.js";
import "../../src/register.js";

const S = { anthropicApiKey: "test" } as unknown as Settings;

describe("TestBuiltinFactoryBindings", () => {
  it("test_builtin_prefixes_registered", () => {
    for (const prefix of ["claude/", "anthropic/", "claude-"]) {
      expect(registry.providers.has(prefix)).toBe(true);
      expect(registry.builtinPrefixes.has(prefix)).toBe(true);
    }
  });

  it("test_factories_construct_expected_classes", () => {
    expect(makeAnthropic(new LLMConfig({ model: "x" }), S)).toBeInstanceOf(AnthropicProvider);
  });
});

describe("TestRoutingAlgorithm", () => {
  it("routes every claude/, anthropic/ and claude- model to AnthropicProvider (TS-only)", () => {
    overrideSettings({ smartGatewayUrl: null, anthropicApiKey: "test" });
    fc.assert(
      fc.property(
        fc.constantFrom("claude/", "anthropic/", "claude-", "CLAUDE-", "Anthropic/"),
        fc.string({ maxLength: 12 }),
        (prefix, rest) => {
          expect(getProvider(new LLMConfig({ model: prefix + rest }))).toBeInstanceOf(
            AnthropicProvider,
          );
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("TestMaxRetriesWiring", () => {
  it("test_anthropic_client_receives_max_retries", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10 }), (n) => {
        const p = makeAnthropic(new LLMConfig({ model: "claude-opus-4-8", maxRetries: n }), S);
        expect((p as AnthropicProvider).client.maxRetries).toBe(n);
      }),
      { numRuns: 20 },
    );
  });
});
