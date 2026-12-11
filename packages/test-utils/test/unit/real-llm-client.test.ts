// TS-only: self-test of the realLlmClient fixture (Python root conftest `real_llm_client`).
import { isLLMClient } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { llmKeyEnvFor, test } from "../../src/fixtures.js";

describe("realLlmClient", () => {
  it("needs the key of the model's provider", () => {
    fc.assert(
      fc.property(fc.string(), (name) => {
        expect(llmKeyEnvFor(`gemini/${name}`)).toBe("GEMINI_API_KEY");
        expect(llmKeyEnvFor(`claude-${name}`)).toBe("ANTHROPIC_API_KEY");
        expect(llmKeyEnvFor(`anthropic/${name}`)).toBe("ANTHROPIC_API_KEY");
        const other = `gpt-${name}`.replace(/gemini/gi, "");
        expect(llmKeyEnvFor(other)).toBe("OPENAI_API_KEY");
      }),
      { numRuns: 50 },
    );
  });

  describe("without a key", () => {
    beforeEach(() => {
      vi.stubEnv("DEFAULT_LLM_MODEL", "gpt-4o-mini");
      vi.stubEnv("OPENAI_API_KEY", "");
    });
    test("skips instead of failing", ({ realLlmClient }) => {
      expect.unreachable(`skipped, got ${String(realLlmClient)}`);
    });
  });

  describe("with a key (not called: construction only)", () => {
    beforeEach(() => {
      vi.stubEnv("DEFAULT_LLM_MODEL", "gpt-4o-mini");
      vi.stubEnv("OPENAI_API_KEY", "sk-test-not-a-real-key");
    });
    test("builds Python's client: temperature 0, 256 tokens, no Langfuse", ({ realLlmClient }) => {
      const client = realLlmClient as unknown as {
        langfuseEnabled: boolean;
        defaultConfig: { model: string; temperature: number; maxTokens: number };
      };
      expect(isLLMClient(realLlmClient)).toBe(true);
      expect(client.langfuseEnabled).toBe(false);
      expect(client.defaultConfig).toMatchObject({
        model: "gpt-4o-mini",
        temperature: 0,
        maxTokens: 256,
      });
    });
  });
});
