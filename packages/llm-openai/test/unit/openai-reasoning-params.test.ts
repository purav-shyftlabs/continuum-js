// Ported from tests/unit/test_openai_reasoning_params.py @ continuum 2.1.0 (fa2f7de)
//
// GPT-5 / o-series parameter handling: static detection (known reasoning models adapt up front)
// and the learned drop-back (an unrecognised model that rejects a parameter is retried and cached).
// Python's sync `complete`/`stream` tests run through `acomplete`/`astream` (sync APIs are dropped,
// spec 03 section 4.2). The SDK's `chat.completions.create` is stubbed; 400s are real
// `OpenAI.BadRequestError`s shaped like the live error body.
import { LEVELS } from "@shyftlabs/continuum-core";
import {
  LLMConfig,
  type LLMConfigInit,
  LLMContextLengthError,
  LLMInvalidRequestError,
  type LLMResponse,
} from "@shyftlabs/continuum-llm";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { GatewayProvider, isReasoningModel, OpenAIProvider } from "../../src/index.js";
import { openaiSdk } from "../../src/sdk.js";

// The SDK copy the providers load, so their instanceof checks see these errors as the SDK's own.
const OpenAI = openaiSdk();

const MESSAGES = [{ role: "user", content: "Reply with exactly one word: hello" }];

beforeEach(() => {
  // The unsupported-param cache is class-level (shared across instances), so reset it per test.
  OpenAIProvider.unsupportedParams.clear();
});

function badRequest(
  param: string | undefined,
  code: string,
  message: string,
): InstanceType<typeof OpenAI.BadRequestError> {
  const body = { message, type: "invalid_request_error", param, code };
  return new OpenAI.BadRequestError(400, body, message, {});
}

const maxTokens400 = () =>
  badRequest(
    "max_tokens",
    "unsupported_parameter",
    "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
  );
const temperature400 = () =>
  badRequest(
    "temperature",
    "unsupported_value",
    "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.",
  );
const context400 = () =>
  badRequest(
    undefined,
    "context_length_exceeded",
    "This model's maximum context length is 128000 tokens.",
  );

/** A response shaped like the real OpenAI SDK completion object. */
function fakeResponse(text: string | null = "hello", finishReason = "stop") {
  return {
    id: "chatcmpl_test_123",
    model: "gpt-5-mini",
    created: 0,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text, tool_calls: null, function_call: null },
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  };
}

/** A provider whose SDK create is a mock answering `outcomes` in order (an Error rejects). */
function providerWith(...outcomes: unknown[]): { provider: OpenAIProvider; create: MockInstance } {
  const provider = new OpenAIProvider({ apiKey: "test-key" });
  const create = vi.spyOn(provider.client.chat.completions, "create");
  for (const o of outcomes) {
    if (o instanceof Error) create.mockRejectedValueOnce(o);
    else create.mockResolvedValueOnce(o as never);
  }
  return { provider, create };
}
const params = (create: MockInstance, i: number) =>
  create.mock.calls[i]?.[0] as Record<string, unknown>;

const build = (init: ConstructorParameters<typeof LLMConfig>[0]) =>
  new OpenAIProvider({ apiKey: "test-key" }).buildKwargs(new LLMConfig(init), null, null);

const REASONING = [
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5-2025-08-07",
  "gpt-5.1",
  "gpt-5.2-chat-latest",
  "gpt-5.4-mini",
  "gpt-5.6-luna",
  "o1",
  "o3-mini",
  "o4-mini",
];
const reasoningModel = fc
  .tuple(
    fc.constantFrom("gpt-5", "o1", "o3", "o4"),
    fc.string({ maxLength: 10 }),
    fc.constantFrom("", "openai/", "azure/"),
  )
  .map(([p, suffix, q]) => `${q}${p}${suffix.replaceAll("/", "")}`);

describe("TestStaticReasoningDetection", () => {
  it.each(REASONING)("test_renames_max_tokens[%s]", (model) => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (n) => {
        const kwargs = build({ model, maxTokens: n, temperature: null });
        expect(kwargs.max_completion_tokens).toBe(n);
        expect(kwargs).not.toHaveProperty("max_tokens");
      }),
      { numRuns: 20 },
    );
  });

  it.each([
    ["temperature", "0.7", { temperature: 0.7 }],
    ["top_p", "0.9", { topP: 0.9 }],
    ["frequency_penalty", "0.5", { frequencyPenalty: 0.5 }],
    ["presence_penalty", "0.5", { presencePenalty: 0.5 }],
    ["stop", "value4", { stop: ["END"] }],
  ] as [string, string, LLMConfigInit][])(
    "test_omits_unsupported_params[%s-%s]",
    (param, _id, init) => {
      expect(build({ model: "gpt-5-mini", ...init })).not.toHaveProperty(param);
    },
  );

  it("test_keeps_supported_params", () => {
    fc.assert(
      fc.property(
        reasoningModel,
        fc.integer(),
        fc.string({ minLength: 1 }),
        (model, seed, user) => {
          const kwargs = build({ model, seed, user, temperature: null });
          expect(kwargs.seed).toBe(seed);
          expect(kwargs.user).toBe(user);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("test_default_temperature_is_dropped", () => {
    expect(build({ model: "gpt-5-mini" })).not.toHaveProperty("temperature");
  });

  it("every reasoning-family model omits the rejected params and renames max_tokens", () => {
    fc.assert(
      fc.property(reasoningModel, (model) => {
        expect(isReasoningModel(model)).toBe(true);
        const kwargs = build({
          model,
          maxTokens: 9,
          temperature: 0.3,
          topP: 0.5,
          frequencyPenalty: 0.1,
          presencePenalty: 0.1,
          stop: ["x"],
        });
        for (const p of [
          "temperature",
          "top_p",
          "frequency_penalty",
          "presence_penalty",
          "stop",
          "max_tokens",
        ]) {
          expect(kwargs).not.toHaveProperty(p);
        }
        expect(kwargs.max_completion_tokens).toBe(9);
      }),
      { numRuns: 50 },
    );
  });
});

describe("TestNonReasoningModelsUnchanged", () => {
  it.each(["gpt-3.5-turbo", "gpt-4-turbo", "gpt-4o-mini", "gpt-4o"])(
    "test_legacy_models_keep_max_tokens_and_temperature[%s]",
    (model) => {
      const kwargs = build({ model, maxTokens: 256, temperature: 0.7, topP: 0.9 });
      expect(kwargs.max_tokens).toBe(256);
      expect(kwargs).not.toHaveProperty("max_completion_tokens");
      expect(kwargs.temperature).toBe(0.7);
      expect(kwargs.top_p).toBe(0.9);
    },
  );

  it("test_openai_prefix_is_stripped_before_matching", () => {
    const kwargs = build({ model: "openai/gpt-5-mini", maxTokens: 64 });
    expect(kwargs.max_completion_tokens).toBe(64);
    expect(kwargs).not.toHaveProperty("max_tokens");
  });
});

describe("TestLearnedDropBack", () => {
  const futureCfg = (init: Partial<ConstructorParameters<typeof LLMConfig>[0]> = {}) =>
    new LLMConfig({ model: "futuremodel-x", maxTokens: 64, temperature: null, ...init });

  it("test_retries_once_renaming_max_tokens", async () => {
    const { provider, create } = providerWith(maxTokens400(), fakeResponse());
    const resp = await provider.acomplete(MESSAGES, futureCfg());
    expect(create).toHaveBeenCalledTimes(2);
    expect(params(create, 0).max_tokens).toBe(64);
    expect(params(create, 1)).not.toHaveProperty("max_tokens");
    expect(params(create, 1).max_completion_tokens).toBe(64);
    expect(OpenAIProvider.unsupportedParams.get("futuremodel-x")?.has("max_tokens")).toBe(true);
    expect(resp.content).toBe("hello");
  });

  it("test_retries_once_dropping_temperature", async () => {
    const { provider, create } = providerWith(temperature400(), fakeResponse());
    await provider.acomplete(MESSAGES, futureCfg({ maxTokens: null, temperature: 0.7 }));
    expect(params(create, 1)).not.toHaveProperty("temperature");
    expect(OpenAIProvider.unsupportedParams.get("futuremodel-x")?.has("temperature")).toBe(true);
  });

  it("test_adapts_repeatedly_when_several_params_are_rejected", async () => {
    const topP400 = badRequest(
      "top_p",
      "unsupported_parameter",
      "Unsupported parameter: 'top_p' is not supported with this model.",
    );
    const { provider, create } = providerWith(
      maxTokens400(),
      temperature400(),
      topP400,
      fakeResponse(),
    );
    const resp = await provider.acomplete(MESSAGES, futureCfg({ temperature: 0.7, topP: 0.9 }));
    expect(create).toHaveBeenCalledTimes(4);
    const final = params(create, 3);
    expect(final.max_completion_tokens).toBe(64);
    for (const p of ["max_tokens", "temperature", "top_p"]) expect(final).not.toHaveProperty(p);
    expect(OpenAIProvider.unsupportedParams.get("futuremodel-x")).toEqual(
      new Set(["max_tokens", "temperature", "top_p"]),
    );
    expect(resp.content).toBe("hello");
  });

  it("test_adaptation_is_bounded", async () => {
    const { provider, create } = providerWith();
    create.mockImplementation(() => Promise.reject(maxTokens400()));
    await expect(provider.acomplete(MESSAGES, futureCfg())).rejects.toThrow();
    // The second 400 names a param no longer present, so adaptation stops.
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("test_cached_model_adapts_up_front", async () => {
    OpenAIProvider.unsupportedParams.set("futuremodel-x", new Set(["max_tokens"]));
    const { provider, create } = providerWith(fakeResponse());
    await provider.acomplete(MESSAGES, futureCfg());
    expect(create).toHaveBeenCalledOnce();
    expect(params(create, 0)).not.toHaveProperty("max_tokens");
    expect(params(create, 0).max_completion_tokens).toBe(64);
  });

  it("test_cache_persists_across_provider_instances", async () => {
    const p1 = providerWith(maxTokens400(), fakeResponse());
    await p1.provider.acomplete(MESSAGES, futureCfg());
    expect(p1.create).toHaveBeenCalledTimes(2);
    const p2 = providerWith(fakeResponse());
    await p2.provider.acomplete(MESSAGES, futureCfg());
    expect(p2.create).toHaveBeenCalledOnce();
  });

  it("test_non_param_400_does_not_retry", async () => {
    const { provider, create } = providerWith(context400());
    await expect(
      provider.acomplete(MESSAGES, new LLMConfig({ model: "gpt-4o-mini", maxTokens: 64 })),
    ).rejects.toBeInstanceOf(LLMContextLengthError);
    expect(create).toHaveBeenCalledOnce();
    expect(OpenAIProvider.unsupportedParams.size).toBe(0);
  });
});

describe("TestErrorClassification", () => {
  it("test_unsupported_param_is_not_context_length_error", async () => {
    const { provider } = providerWith(maxTokens400(), maxTokens400());
    const err = await provider
      .acomplete(
        MESSAGES,
        new LLMConfig({ model: "futuremodel-x", maxTokens: 64, temperature: null }),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMInvalidRequestError);
    expect(err).not.toBeInstanceOf(LLMContextLengthError);
  });
});

describe("TestAsyncAndStreaming", () => {
  it("test_acomplete_retries_once", async () => {
    const { provider, create } = providerWith(maxTokens400(), fakeResponse("hi"));
    const resp: LLMResponse = await provider.acomplete(
      MESSAGES,
      new LLMConfig({ model: "futuremodel-x", maxTokens: 64, temperature: null }),
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(params(create, 1).max_completion_tokens).toBe(64);
    expect(resp.content).toBe("hi");
  });

  it("test_stream_retries_without_double_emit", async () => {
    async function* chunks() {
      for (const text of ["hel", "lo"]) {
        yield {
          id: "c1",
          model: "gpt-5-mini",
          choices: [
            { delta: { content: text, role: "assistant", tool_calls: null }, finish_reason: null },
          ],
        };
      }
    }
    const { provider, create } = providerWith(maxTokens400(), chunks());
    const out = [];
    for await (const c of provider.astream(
      MESSAGES,
      new LLMConfig({ model: "futuremodel-x", maxTokens: 64, temperature: null }),
    ))
      out.push(c);
    expect(create).toHaveBeenCalledTimes(2);
    expect(out.map((c) => c.content ?? "").join("")).toBe("hello");
  });
});

describe("TestTruncationWarning", () => {
  async function warningsFor(
    content: string | null,
    finishReason: string,
    maxTokens: number,
  ): Promise<string[]> {
    const { provider } = providerWith(fakeResponse(content, finishReason));
    const logs = captureLogs({ logger: "continuum.llm.providers.openai_provider" });
    await provider.acomplete(MESSAGES, new LLMConfig({ model: "gpt-5-mini", maxTokens }));
    return logs.records.filter((r) => r.levelno >= LEVELS.WARNING).map((r) => r.getMessage());
  }

  it("test_warns_when_reasoning_budget_consumed", async () => {
    expect(
      (await warningsFor("", "length", 32)).some((m) => m.includes("max_completion_tokens")),
    ).toBe(true);
  });

  it("test_no_warning_on_normal_completion", async () => {
    expect(
      (await warningsFor("hello", "stop", 512)).some((m) => m.includes("max_completion_tokens")),
    ).toBe(false);
  });

  it("test_no_warning_when_truncated_but_content_present", async () => {
    expect(
      (await warningsFor("partial", "length", 32)).some((m) => m.includes("max_completion_tokens")),
    ).toBe(false);
  });
});

describe("TestGatewayInheritance", () => {
  const gateway = () =>
    new GatewayProvider({
      gatewayUrl: "https://gw.example/v1",
      apiKey: "test-key",
      routerMode: null,
    });

  it("test_gateway_renames_max_tokens_for_pinned_model", () => {
    const kwargs = gateway().buildKwargs(
      new LLMConfig({ model: "openai/gpt-5-mini", maxTokens: 128 }),
      null,
      null,
    );
    expect(kwargs.max_completion_tokens).toBe(128);
    expect(kwargs).not.toHaveProperty("max_tokens");
    expect(kwargs).not.toHaveProperty("temperature");
  });

  it("test_gateway_tier_keeps_max_tokens_for_the_gateway_to_rewrite", () => {
    const kwargs = gateway().buildKwargs(
      new LLMConfig({ model: "gpt-5-mini", maxTokens: 128 }),
      null,
      null,
    );
    expect(kwargs.model).toBe("auto/mid");
    expect(kwargs.max_tokens).toBe(128);
  });
});
