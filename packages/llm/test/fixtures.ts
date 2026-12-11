// Port of tests/integration/test_llm/conftest.py: live LLMClient fixtures (vitest `test.extend`).
// The client is built from TEST_OPENAI_MODEL (default gpt-4o-mini) and DEFAULT_LLM_MAX_TOKENS
// (default 100); a test that uses one is skipped when OPENAI_API_KEY is not set.
import { settings } from "@shyftlabs/continuum-core";
import { test as base, type TestAPI } from "vitest";
import { LLMClient } from "../src/client.js";
import { LLMConfig } from "../src/config.js";
// Route models to the real providers, as Python's LLMClient does out of the box.
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";

export interface LlmFixtures {
  testModel: string;
  testMaxTokens: number;
  llmClient: LLMClient;
  llmClientWithLangfuse: LLMClient;
}

const build = (model: string, maxTokens: number, enableLangfuse: boolean) =>
  new LLMClient({
    config: new LLMConfig({ model, maxTokens, temperature: settings.defaultLlmTemperature }),
    enableLangfuse,
  });

/** `it` extended with the test_llm conftest fixtures. */
export const test: TestAPI<LlmFixtures> = base.extend<LlmFixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: vitest fixtures must destructure their context.
  testModel: async ({}, use) => use(process.env.TEST_OPENAI_MODEL || "gpt-4o-mini"),
  // biome-ignore lint/correctness/noEmptyPattern: vitest fixtures must destructure their context.
  testMaxTokens: async ({}, use) =>
    use(Number.parseInt(process.env.DEFAULT_LLM_MAX_TOKENS || "100", 10)),
  llmClient: async ({ testModel, testMaxTokens, skip }, use) => {
    if (!process.env.OPENAI_API_KEY) skip("OPENAI_API_KEY not set (live LLM test)");
    await use(build(testModel, testMaxTokens, false));
  },
  llmClientWithLangfuse: async ({ testModel, testMaxTokens, skip }, use) => {
    if (!process.env.OPENAI_API_KEY) skip("OPENAI_API_KEY not set (live LLM test)");
    await use(build(testModel, testMaxTokens, true));
  },
});
