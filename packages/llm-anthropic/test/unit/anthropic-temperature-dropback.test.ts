// Ported from tests/unit/test_anthropic_temperature_dropback.py @ continuum 2.1.0 (fa2f7de)
//
// The Anthropic provider's error-driven temperature drop-back: Claude 4.6+ adaptive-thinking models
// reject an explicit `temperature` with a 400, so the provider strips it and retries once, then
// remembers the model. Mock-first: the SDK client is stubbed. Python's sync `complete`/`stream` are
// dropped in TS (spec 03 section 4.2), so those cases run through `acomplete`/`astream`.

import { LLMConfig, LLMContextLengthError, type StreamChunk } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../../src/index.js";
import { anthropicSdk } from "../../src/sdk.js";

const MESSAGES = [{ role: "user", content: "Reply with exactly one word: hello" }];

// The temp-unsupported cache is class-level (shared across instances), so reset it per test.
beforeEach(() => AnthropicProvider.tempUnsupported.clear());

const badRequest = (message: string): Error =>
  // The SDK copy the provider loaded, so its instanceof checks see the error as the SDK's own.
  new (anthropicSdk().BadRequestError)(400, undefined, message, {});
const temperature400 = (): Error =>
  badRequest("temperature: unexpected parameter; temperature is not supported");
const context400 = (): Error => badRequest("prompt is too long: 300000 tokens > 200000 maximum");

/** A response shaped like the real Anthropic SDK message object. */
const fakeResponse = (text = "hello") => ({
  id: "msg_test_123",
  content: [{ type: "text", text }],
  usage: { input_tokens: 5, output_tokens: 2 },
  stop_reason: "end_turn",
});

function provider(): { p: AnthropicProvider; create: ReturnType<typeof vi.fn> } {
  const p = new AnthropicProvider({ apiKey: "test-key" });
  const create = vi.fn();
  p.client.messages.create = create as never;
  return { p, create };
}

const sent = (create: ReturnType<typeof vi.fn>, i: number): Record<string, unknown> =>
  create.mock.calls[i]?.[0] as Record<string, unknown>;

describe("TestCompleteDropBack", () => {
  it("test_retries_once_without_temperature", async () => {
    const { p, create } = provider();
    create.mockRejectedValueOnce(temperature400()).mockResolvedValueOnce(fakeResponse());
    const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature: 0.7, maxTokens: 16 });
    const resp = await p.acomplete(MESSAGES, cfg);
    expect(create).toHaveBeenCalledTimes(2);
    expect(sent(create, 0).temperature).toBe(0.7);
    expect(sent(create, 1)).not.toHaveProperty("temperature");
    expect(AnthropicProvider.tempUnsupported.has("claude-opus-4-8")).toBe(true);
    expect(resp.content).toBe("hello");
  });

  it("test_cached_model_omits_temperature_up_front", async () => {
    const { p, create } = provider();
    AnthropicProvider.tempUnsupported.add("claude-opus-4-8");
    create.mockResolvedValue(fakeResponse());
    const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature: 0.7, maxTokens: 16 });
    const resp = await p.acomplete(MESSAGES, cfg);
    expect(create).toHaveBeenCalledTimes(1);
    expect(sent(create, 0)).not.toHaveProperty("temperature");
    expect(resp.content).toBe("hello");
  });

  it("test_cache_persists_across_provider_instances", async () => {
    const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature: 0.7, maxTokens: 16 });
    const first = provider();
    first.create.mockRejectedValueOnce(temperature400()).mockResolvedValueOnce(fakeResponse());
    await first.p.acomplete(MESSAGES, cfg);
    expect(first.create).toHaveBeenCalledTimes(2);
    // A brand-new instance (as getProvider would create) must skip the retry.
    const second = provider();
    second.create.mockResolvedValue(fakeResponse());
    await second.p.acomplete(MESSAGES, cfg);
    expect(second.create).toHaveBeenCalledTimes(1);
    expect(sent(second.create, 0)).not.toHaveProperty("temperature");
  });

  it("test_non_temperature_400_does_not_retry", async () => {
    const { p, create } = provider();
    create.mockRejectedValue(context400());
    const cfg = new LLMConfig({
      model: "claude-3-5-sonnet-20241022",
      temperature: 0.3,
      maxTokens: 16,
    });
    await expect(p.acomplete(MESSAGES, cfg)).rejects.toBeInstanceOf(LLMContextLengthError);
    expect(create).toHaveBeenCalledTimes(1);
    expect(AnthropicProvider.tempUnsupported.size).toBe(0);
  });

  it("test_successful_call_keeps_temperature_for_normal_model", async () => {
    const { p, create } = provider();
    create.mockResolvedValue(fakeResponse());
    const cfg = new LLMConfig({
      model: "claude-3-5-sonnet-20241022",
      temperature: 0.3,
      maxTokens: 16,
    });
    await p.acomplete(MESSAGES, cfg);
    expect(create).toHaveBeenCalledTimes(1);
    expect(sent(create, 0).temperature).toBe(0.3);
  });
});

describe("TestAcompleteDropBack", () => {
  it("test_async_retries_once_without_temperature", async () => {
    const { p, create } = provider();
    create.mockRejectedValueOnce(temperature400()).mockResolvedValueOnce(fakeResponse("hi"));
    const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature: 0.7, maxTokens: 16 });
    const resp = await p.acomplete(MESSAGES, cfg);
    expect(create).toHaveBeenCalledTimes(2);
    expect(sent(create, 1)).not.toHaveProperty("temperature");
    expect(resp.content).toBe("hi");
  });
});

/** Minimal stand-in for the SDK's MessageStream: text deltas, then the final message. */
function fakeStream(texts: string[], final: unknown) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start" };
      for (const text of texts) {
        yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
      }
    },
    finalMessage: async () => final,
  };
}

describe("TestStreamDropBack", () => {
  it("test_stream_retries_without_double_emit", async () => {
    const p = new AnthropicProvider({ apiKey: "test-key" });
    const stream = vi
      .fn()
      .mockImplementationOnce(() => {
        throw temperature400();
      })
      .mockImplementationOnce(() => fakeStream(["hel", "lo"], fakeResponse("hello")));
    p.client.messages.stream = stream as never;
    const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature: 0.7, maxTokens: 16 });
    const chunks: StreamChunk[] = [];
    for await (const c of p.astream(MESSAGES, cfg)) chunks.push(c);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(stream.mock.calls[1]?.[0]).not.toHaveProperty("temperature");
    expect(chunks.map((c) => c.content ?? "").join("")).toBe("hello");
    expect(chunks.at(-1)).toMatchObject({ is_finished: true, finish_reason: "stop" });
    expect(AnthropicProvider.tempUnsupported.has("claude-opus-4-8")).toBe(true);
  });
});

describe("TestBuildKwargsCache", () => {
  it("test_build_kwargs_omits_temperature_for_cached_model", () => {
    const p = new AnthropicProvider({ apiKey: "test-key" });
    AnthropicProvider.tempUnsupported.add("claude-opus-4-8");
    const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature: 0.7 });
    expect(p.buildKwargs(MESSAGES, cfg, null, null)).not.toHaveProperty("temperature");
  });

  it("test_build_kwargs_keeps_temperature_for_unknown_model", () => {
    const p = new AnthropicProvider({ apiKey: "test-key" });
    const cfg = new LLMConfig({ model: "claude-3-5-sonnet-20241022", temperature: 0.5 });
    expect(p.buildKwargs(MESSAGES, cfg, null, null).temperature).toBe(0.5);
  });
});

describe("properties", () => {
  it("only a temperature 400 retries, at most once, and only when temperature was sent", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant(null), fc.double({ min: 0, max: 1, noNaN: true })),
        fc.array(fc.constantFrom("temp400", "ctx400", "ok"), { minLength: 1, maxLength: 3 }),
        async (temperature, outcomes) => {
          AnthropicProvider.tempUnsupported.clear();
          const { p, create } = provider();
          for (const o of outcomes) {
            if (o === "ok") create.mockResolvedValueOnce(fakeResponse());
            else create.mockRejectedValueOnce(o === "temp400" ? temperature400() : context400());
          }
          const cfg = new LLMConfig({ model: "claude-opus-4-8", temperature, maxTokens: 16 });
          const result = await p.acomplete(MESSAGES, cfg).then(
            (r) => r.content,
            (e: Error) => e.name,
          );
          const retried = outcomes[0] === "temp400" && temperature !== null;
          expect(create).toHaveBeenCalledTimes(retried ? 2 : 1);
          const last = outcomes[retried ? 1 : 0];
          // A 400 without "context"/"token" is an invalid request; an unstubbed call returns
          // nothing, which fails to parse and surfaces as a generic LLMError.
          const expected = {
            ok: "hello",
            ctx400: "LLMContextLengthError",
            temp400: "LLMInvalidRequestError",
          } as Record<string, string>;
          expect(result).toBe(last === undefined ? "LLMError" : expected[last]);
          expect(AnthropicProvider.tempUnsupported.has("claude-opus-4-8")).toBe(retried);
        },
      ),
      { numRuns: 60 },
    );
  });
});
