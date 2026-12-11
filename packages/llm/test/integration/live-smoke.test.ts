// TS-only: live smoke tests of LLMClient (spec 03 WP7): one chat per provider and one stream.
// Each is skipped unless its provider key is set; credential failures skip instead of failing.
//
//   OPENAI_API_KEY=... GEMINI_API_KEY=... ANTHROPIC_API_KEY=... \
//     pnpm exec vitest run --project integration packages/llm
import { skipOnApiError } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it, type TestContext } from "vitest";
import { LLMClient } from "../../src/client.js";
import { LLMConfig } from "../../src/config.js";
import { test } from "../fixtures.js";

const env = process.env;
const PROVIDERS = [
  ["OpenAI", "OPENAI_API_KEY", env.TEST_OPENAI_MODEL || "gpt-4o-mini"],
  ["Anthropic", "ANTHROPIC_API_KEY", env.TEST_ANTHROPIC_MODEL || "claude-haiku-4-5"],
  ["Gemini", "GEMINI_API_KEY", env.TEST_GEMINI_MODEL || "gemini/gemini-2.5-flash"],
] as const;

const ask = [{ role: "user" as const, content: "Reply with the single word: pong" }];

describe("LLMClient live", () => {
  for (const [name, key, model] of PROVIDERS) {
    it.skipIf(!env[key])(
      `chat via ${name}`,
      skipOnApiError(async () => {
        const client = new LLMClient({
          config: new LLMConfig({ model, maxTokens: 256 }),
          enableLangfuse: false,
        });
        const response = await client.chat(ask, { autoSession: false });
        expect(response.content?.toLowerCase()).toContain("pong");
        expect(response.usage?.total_tokens ?? 0).toBeGreaterThan(0);
      }),
    );
  }

  test("chatStream via the conftest llmClient", async ({ llmClient, skip }) => {
    // skipOnApiError reads only ctx.skip; fixtures need the destructured parameter above.
    await skipOnApiError(async () => {
      let text = "";
      for await (const chunk of llmClient.chatStream(ask)) text += chunk.content ?? "";
      expect(text.toLowerCase()).toContain("pong");
    })({ skip } as unknown as TestContext);
  });
});
