// Ported from tests/unit/llm/test_client.py @ continuum 2.1.0 (fa2f7de)
//
// Python's sync chat_sync is dropped (spec 03 §4.2); its tests drive the deprecated complete()
// alias, which runs chat().
import { captureLogs, LEVELS, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { internals, LLMClient } from "../../src/client.js";
import { LLMConfig } from "../../src/config.js";
import {
  LLMAuthenticationError,
  LLMError,
  LLMRateLimitError,
  LLMTimeoutError,
} from "../../src/exceptions.js";
import type { ProviderCallOptions } from "../../src/providers/base.js";
import { fakeProvider, makeResponse, useProvider } from "./client-fakes.js";

const hi = [{ role: "user" as const, content: "hi" }];
const client = () => new LLMClient({ enableLangfuse: false });

describe("TestLLMClientInit", () => {
  it("test_client_initialization", () => {
    const setup = vi.spyOn(internals, "setupLangfuse");
    const c = client();
    expect(c.defaultConfig).toBeInstanceOf(LLMConfig);
    expect(c.langfuseEnabled).toBe(false);
    expect(setup).not.toHaveBeenCalled();
  });

  it("test_client_initialization_langfuse_fails", () => {
    vi.spyOn(internals, "setupLangfuse").mockImplementation(() => {
      throw new Error("no langfuse");
    });
    const logs = captureLogs({ logger: "continuum.llm.client" });
    const c = new LLMClient({ enableLangfuse: true });
    expect(c.langfuseEnabled).toBe(true);
    expect(logs.text()).toContain("Langfuse setup skipped (not configured or unavailable)");
  });

  it("test_client_with_rate_limiter", () => {
    fc.assert(
      fc.property(fc.option(fc.integer({ min: -5, max: 10_000 })), (rpm) => {
        const c = new LLMClient({
          config: new LLMConfig({ rateLimitRpm: rpm }),
          enableLangfuse: false,
        });
        expect(c.rateLimiter !== null).toBe(rpm !== null && rpm > 0);
        if (c.rateLimiter) expect(c.rateLimiter.tokens).toBe(rpm);
      }),
      { numRuns: 30 },
    );
  });
});

describe("TestLLMClientConversions", () => {
  it("test_convert_messages_from_chat_message", () => {
    fc.assert(
      fc.property(fc.string(), (content) => {
        const [out] = client().convertMessages([{ role: "user", content }]);
        expect(out).toEqual({ role: "user", content });
      }),
      { numRuns: 30 },
    );
  });

  it("test_convert_messages_from_dict", () => {
    fc.assert(
      fc.property(
        fc.array(fc.dictionary(fc.string(), fc.jsonValue()), { maxLength: 5 }),
        (msgs) => {
          const out = client().convertMessages(msgs);
          expect(out).toHaveLength(msgs.length);
          for (const [i, m] of out.entries()) expect(m).toBe(msgs[i]);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("test_convert_tools", () => {
    const out = client().convertTools([
      { type: "function", function: { name: "fn", description: "d" } },
    ]);
    expect(out?.[0]?.type).toBe("function");
  });

  it("test_convert_tools_none", () => {
    expect(client().convertTools(null)).toBeNull();
    expect(client().convertTools(undefined)).toBeNull();
  });
});

describe("TestLLMClientMetadata", () => {
  it("test_build_metadata_without_langfuse", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (meta) => {
        expect(client().buildMetadata(null, meta)).toBe(meta);
      }),
      { numRuns: 20 },
    );
    expect(client().buildMetadata()).toEqual({});
  });

  it("test_build_metadata_with_langfuse", () => {
    vi.spyOn(internals, "getLangfuseMetadata").mockReturnValue({ trace_id: "t1" });
    const c = client();
    c.langfuseEnabled = true;
    const metadata = c.buildMetadata([{ type: "function", function: { name: "a" } }, {}]);
    expect(metadata.trace_id).toBe("t1");
    expect(metadata.tools_available).toEqual(["a", "unknown"]);
  });
});

describe("TestLLMClientExceptionHandling", () => {
  const errors = [
    ["test_provider_auth_error_propagates", LLMAuthenticationError],
    ["test_provider_rate_limit_propagates", LLMRateLimitError],
    ["test_provider_generic_error_propagates", LLMError],
  ] as const;
  for (const [name, ErrorClass] of errors) {
    it(name, async () => {
      const provider = fakeProvider();
      provider.acomplete.mockRejectedValue(
        new ErrorClass("failed", { model: "gpt-4", provider: "openai" }),
      );
      useProvider(provider);
      await expect(client().complete(hi, { autoSession: false })).rejects.toBeInstanceOf(
        ErrorClass,
      );
    });
  }
});

describe("TestLLMClientProvider", () => {
  it("test_get_provider_from_model", () => {
    const c = client();
    expect(c.getProviderFromModel("gpt-4")).toBe("openai");
    expect(c.getProviderFromModel("claude-3-opus")).toBe("anthropic");
    expect(c.getProviderFromModel("gemini/gemini-pro")).toBe("gemini");
    expect(c.getProviderFromModel("unknown-model")).toBe("unknown");
    fc.assert(
      fc.property(fc.string(), fc.string(), (prefix, rest) => {
        // A slash wins over every family prefix: the text before the first "/" is returned.
        const model = `${prefix.replaceAll("/", "")}/${rest}`;
        expect(c.getProviderFromModel(model)).toBe(model.split("/")[0]);
      }),
      { numRuns: 50 },
    );
  });
});

describe("TestLLMClientJsonHelpers", () => {
  it("test_log_json_mode_status_json_mode", () => {
    const logs = captureLogs({ logger: "continuum.llm.client" });
    client().logJsonModeStatus(new LLMConfig({ jsonMode: true, model: "m1" }));
    client().logJsonModeStatus(new LLMConfig({ jsonMode: false, model: "m2" }));
    expect(logs.text()).toEqual(["JSON mode active: json_object for model m1"]);
  });

  it("test_validate_json_response_valid", () => {
    const logs = captureLogs({ logger: "continuum.llm.client", level: LEVELS.WARNING });
    client().validateJsonResponse('{"key": "val"}', new LLMConfig({ jsonMode: true }));
    client().validateJsonResponse(null, new LLMConfig({ jsonMode: true }));
    client().validateJsonResponse("hello", new LLMConfig({ jsonMode: false }));
    expect(logs.records).toHaveLength(0);
  });

  it("test_validate_json_response_invalid", () => {
    const logs = captureLogs({ logger: "continuum.llm.client", level: LEVELS.WARNING });
    client().validateJsonResponse("{invalid", new LLMConfig({ jsonMode: true }));
    client().validateJsonResponse("not json", new LLMConfig({ jsonMode: true }));
    expect(logs.records.map((r) => r.getMessage())).toEqual([
      "LLM response is not JSON despite JSON mode being enabled",
      "LLM response is not JSON despite JSON mode being enabled",
    ]);
  });

  it("test_apply_json_mode_compat_gemini", () => {
    const config = new LLMConfig({ jsonMode: true, model: "gemini/gemini-2.5-flash" });
    const tools = [{ type: "function", function: { name: "fn" } }];
    const result = client().applyJsonModeCompat(config, tools);
    expect(result.jsonMode).toBe(false);
    expect(result.responseFormat).toBeNull();
    expect(config.jsonMode).toBe(true); // a copy, as Python's model_copy
    // Without tools nothing changes, for any model.
    expect(client().applyJsonModeCompat(config, [])).toBe(config);
    expect(client().applyJsonModeCompat(config, null)).toBe(config);
  });

  it("test_apply_json_mode_compat_openai_unchanged", () => {
    const config = new LLMConfig({ jsonMode: true, model: "gpt-4o" });
    const result = client().applyJsonModeCompat(config, [
      { type: "function", function: { name: "fn" } },
    ]);
    expect(result.jsonMode).toBe(true);
  });
});

describe("TestJsonModeWarningIsNotFenceBlind", () => {
  const warningsFor = (content: string): string[] => {
    const logs = captureLogs({ logger: "continuum.llm.client", level: LEVELS.WARNING });
    client().validateJsonResponse(content, new LLMConfig({ jsonMode: true }));
    return logs.records.map((r) => r.getMessage());
  };
  const jsonObject = fc.dictionary(fc.string(), fc.jsonValue()).map((o) => JSON.stringify(o));

  it("test_fenced_json_is_silent", () => {
    fc.assert(
      fc.property(jsonObject, (json) => {
        expect(warningsFor(`\`\`\`json\n${json}\n\`\`\``)).toEqual([]);
      }),
      { numRuns: 30 },
    );
  });

  it("test_prose_wrapped_json_is_silent", () => {
    fc.assert(
      fc.property(jsonObject, fc.stringMatching(/^[A-Za-z !:]{0,20}$/), (json, prose) => {
        expect(warningsFor(`${prose}\n${json}`)).toEqual([]);
      }),
      { numRuns: 30 },
    );
  });

  it("test_bare_json_is_silent", () => {
    fc.assert(
      fc.property(jsonObject, (json) => {
        expect(warningsFor(json)).toEqual([]);
      }),
      { numRuns: 30 },
    );
  });

  it("test_genuinely_unparseable_output_still_warns", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z' .,]{1,40}$/), (text) => {
        expect(warningsFor(`${text}x`)).toHaveLength(1);
      }),
      { numRuns: 30 },
    );
  });

  it("test_broken_json_still_warns", () => {
    expect(warningsFor('{"key": ')).toHaveLength(1);
  });
});

describe("TestLLMClientChatSync", () => {
  it("test_chat_sync", async () => {
    const provider = fakeProvider(makeResponse({ content: "Hello!", model: "gpt-4" }));
    useProvider(provider);
    const result = await client().complete(hi, { autoSession: false });
    expect(result.content).toBe("Hello!");
    expect(result.model).toBe("gpt-4");
    expect(provider.acomplete).toHaveBeenCalledOnce();
  });
});

describe("TestLLMClientChatAsync", () => {
  it("test_chat_async", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string({ minLength: 1 }), async (content, model) => {
        const provider = fakeProvider(makeResponse({ content, model }));
        const spy = useProvider(provider);
        const result = await client().chat(hi, { autoSession: false });
        expect(result.content).toBe(content);
        expect(result.model).toBe(model);
        expect(provider.acomplete).toHaveBeenCalledOnce();
        spy.mockRestore();
      }),
      { numRuns: 15 },
    );
  });
});

describe("TestLLMTotalDeadline", () => {
  it("test_deadline_derivation", () => {
    expect(
      LLMClient.totalLlmDeadline(new LLMConfig({ model: "m", timeout: 60, maxRetries: 3 })),
    ).toBe(264);
    expect(
      LLMClient.totalLlmDeadline(new LLMConfig({ model: "m", timeout: 60, maxRetries: 0 })),
    ).toBe(60);
    expect(LLMClient.totalLlmDeadline(new LLMConfig({ model: "m", timeout: 0 }))).toBeNull();
    fc.assert(
      fc.property(
        fc.double({ min: -100, max: 1000, noNaN: true }),
        fc.integer({ min: -3, max: 10 }),
        (timeout, maxRetries) => {
          const d = LLMClient.totalLlmDeadline(new LLMConfig({ model: "m", timeout, maxRetries }));
          const r = Math.max(0, maxRetries);
          expect(d).toBe(timeout > 0 ? timeout * (r + 1) + r * 8 : null);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("test_hanging_call_raises_timeout_not_hangs", async () => {
    overrideSettings({ contextManagementEnabled: false });
    let seen: ProviderCallOptions | undefined;
    const provider = fakeProvider();
    provider.acomplete.mockImplementation((_m, _c, _t, _tc, options) => {
      seen = options;
      return new Promise(() => undefined); // hangs forever without the deadline
    });
    useProvider(provider);
    const started = performance.now();
    const err = await client()
      .chat(hi, {
        config: new LLMConfig({ model: "gpt-4o-mini", timeout: 1, maxRetries: 0 }),
        autoSession: false,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMTimeoutError);
    expect((err as LLMTimeoutError).message).toBe(
      "LLM call exceeded total deadline of 1s (per-attempt timeout=1s, max_retries=0); aborted to avoid an unbounded hang.",
    );
    expect((err as LLMTimeoutError).timeout).toBe(1);
    expect(performance.now() - started).toBeLessThan(10_000);
    // The abort reaches the provider, so the HTTP request is cancelled too.
    expect(seen?.signal?.aborted).toBe(true);
  });

  it("test_fast_call_unaffected", async () => {
    const provider = fakeProvider(makeResponse({ content: "ok" }));
    useProvider(provider);
    const result = await client().chat(hi, {
      config: new LLMConfig({ model: "gpt-4o-mini", timeout: 60, maxRetries: 3 }),
      autoSession: false,
    });
    expect(result.content).toBe("ok");
    expect(provider.acomplete.mock.calls[0]?.[4]?.signal?.aborted).toBe(false);
  });
});
