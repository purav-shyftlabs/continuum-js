// Ported from tests/integration/test_llm_client.py @ continuum 2.1.0 (fa2f7de)
//
// Real LLM API calls through the realLlmClient fixture (DEFAULT_LLM_MODEL, temperature 0, 256
// tokens); every test skips when the model's provider key is not set.
import { test as base, skipOnApiError } from "@shyftlabs/continuum-test-utils";
import { describe, expect, type TestContext } from "vitest";
import type { LLMClient } from "../../src/client.js";

const test = base.extend<{ client: LLMClient }>({
  client: async ({ realLlmClient }, use) => use(realLlmClient as unknown as LLMClient),
});

/** Run `fn`, skipping on a credential error (`@skip_on_api_error`). */
const live = (skip: TestContext["skip"], fn: () => Promise<void>) =>
  skipOnApiError(fn)({ skip } as unknown as TestContext);

describe("TestLLMClientIntegration", () => {
  test("test_chat_returns_response", async ({ client, skip }) => {
    await live(skip, async () => {
      const response = await client.chat(
        [{ role: "user", content: "Reply with exactly one word: hello" }],
        { autoSession: false },
      );
      expect(response.content?.length ?? 0).toBeGreaterThan(0);
    });
  });

  test("test_chat_stream_yields_chunks", async ({ client, skip }) => {
    await live(skip, async () => {
      const chunks = [];
      for await (const chunk of client.chatStream([
        { role: "user", content: "Count from 1 to 3" },
      ])) {
        chunks.push(chunk);
      }
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.filter((c) => c.content).length).toBeGreaterThan(0);
    });
  });

  test("test_count_tokens_real_model", ({ client }) => {
    const count = client.countTokens([
      { role: "user", content: "Hello, how are you doing today?" },
    ]);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(100);
  });

  test("test_count_tokens_fallback_for_unknown_model", ({ client }) => {
    expect(
      client.countTokens([{ role: "user", content: "x".repeat(300) }], "fake-model-999"),
    ).toBeGreaterThan(0);
  });

  test("test_chat_with_system_message", async ({ client, skip }) => {
    await live(skip, async () => {
      const response = await client.chat(
        [
          { role: "system", content: "You are a helpful assistant. Be concise." },
          { role: "user", content: "What is 2+2?" },
        ],
        { autoSession: false },
      );
      expect(response.content).toContain("4");
    });
  });

  test("test_chat_usage_returned", async ({ client, skip }) => {
    await live(skip, async () => {
      const response = await client.chat([{ role: "user", content: "Say hi" }], {
        autoSession: false,
      });
      expect(response.usage?.total_tokens ?? 0).toBeGreaterThan(0);
    });
  });
});
