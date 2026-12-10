// Ported from tests/unit/llm/test_client_full.py @ continuum 2.1.0 (fa2f7de)
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LLMClient } from "../../src/client.js";
import type { ChatOptions } from "../../src/client-support.js";
import { LLMConfig } from "../../src/config.js";
import { fakeProvider, makeResponse, useProvider } from "./client-fakes.js";

const hi = [{ role: "user" as const, content: "Hi" }];

describe("TestLLMClientInit", () => {
  it("test_default_init", () => {
    const client = new LLMClient();
    expect(client.defaultConfig).toBeInstanceOf(LLMConfig);
  });

  it("test_custom_config", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.double({ min: 0, max: 2, noNaN: true }),
        (model, temperature) => {
          const client = new LLMClient({
            config: new LLMConfig({ model, temperature }),
            enableLangfuse: false,
          });
          expect(client.defaultConfig.model).toBe(model);
          expect(client.defaultConfig.temperature).toBe(temperature);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("test_langfuse_enabled", () => {
    expect(new LLMClient({ enableLangfuse: false }).langfuseEnabled).toBe(false);
    expect(new LLMClient().langfuseEnabled).toBe(true);
  });
});

describe("TestLLMClientProperties", () => {
  it("test_default_config", () => {
    expect(new LLMClient().defaultConfig).not.toBeNull();
  });
});

describe("TestLLMClientChat", () => {
  it("test_chat_basic", async () => {
    useProvider(fakeProvider(makeResponse({ model: "gpt-4o", content: "Hello!" })));
    const result = await new LLMClient({ enableLangfuse: false }).chat(hi, { autoSession: false });
    expect(result.content).toBe("Hello!");
    expect(result.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  });

  it("test_chat_with_model_override", async () => {
    // Python's **kwargs swallow `model=`; the call still uses the client's default config.
    const provider = fakeProvider(makeResponse({ model: "gpt-4", content: "response" }));
    useProvider(provider);
    const client = new LLMClient({ enableLangfuse: false });
    const options = { model: "gpt-4", autoSession: false } as ChatOptions;
    const result = await client.chat(hi, options);
    expect(result.content).toBe("response");
    expect(provider.acomplete.mock.calls[0]?.[1]).toBe(client.defaultConfig);
  });

  it("test_chat_exception", async () => {
    const provider = fakeProvider();
    provider.acomplete.mockRejectedValue(new Error("API Error"));
    useProvider(provider);
    await expect(
      new LLMClient({ enableLangfuse: false }).chat(hi, { autoSession: false }),
    ).rejects.toThrow("API Error");
  });
});

describe("TestLLMClientConvertMessages", () => {
  it("test_convert_messages_chat_message", () => {
    const result = new LLMClient().convertMessages([{ role: "user", content: "hello" }]);
    expect(result).toHaveLength(1);
  });

  it("test_convert_messages_dict", () => {
    expect(Array.isArray(new LLMClient().convertMessages([{ role: "user", content: "x" }]))).toBe(
      true,
    );
  });

  it("test_convert_messages_mixed", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("user", "assistant", "system"), { maxLength: 8 }),
        (roles) => {
          const msgs = roles.map((role, i) =>
            i % 2 ? { role, content: `m${i}` } : { role, content: `m${i}`, extra: i },
          );
          expect(new LLMClient().convertMessages(msgs)).toHaveLength(roles.length);
        },
      ),
      { numRuns: 20 },
    );
  });
});
