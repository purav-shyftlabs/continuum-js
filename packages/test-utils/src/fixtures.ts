import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ILLMClient } from "@shyftlabs/continuum-core";
import type { Redis } from "ioredis";
import { test as base, type TestAPI } from "vitest";
import { type Container, getContainer, resetContainer } from "./pending.js";
import { type MilvusLike, type QdrantLike, realMilvus, realQdrant, realRedis } from "./services.js";

export interface Fixtures {
  /** `test-` plus 12 hex chars, unique per test. */
  testId: string;
  sessionId: string;
  userId: string;
  /** Fresh temp directory, removed after the test (`tmp_path`). */
  tmpDir: string;
  /** A freshly reset service container, reset again afterwards. */
  container: Container;
  realRedis: Redis;
  realQdrant: QdrantLike;
  realMilvus: MilvusLike;
  /** Live LLMClient (Python `real_llm_client`); skips when the model's provider key is unset. */
  realLlmClient: ILLMClient;
}

/** The API key env var a live call to `model` needs (Gemini, Anthropic, else OpenAI). */
export function llmKeyEnvFor(model: string): string {
  const m = model.toLowerCase();
  if (m.includes("gemini") || m.startsWith("google/")) return "GEMINI_API_KEY";
  if (m.startsWith("claude") || m.startsWith("anthropic/")) return "ANTHROPIC_API_KEY";
  return "OPENAI_API_KEY";
}

// Non-literal specifiers: test-utils takes no type dependency on the llm packages (they depend on
// test-utils for their own tests); the vitest alias resolves them to src.
const LLM = "@shyftlabs/continuum-llm";
const PROVIDER_REGISTRATIONS = [
  "@shyftlabs/continuum-llm-openai/register",
  "@shyftlabs/continuum-llm-anthropic/register",
];

async function makeRealLlmClient(model: string): Promise<ILLMClient> {
  for (const reg of PROVIDER_REGISTRATIONS) await import(/* @vite-ignore */ reg);
  const { LLMClient, LLMConfig } = (await import(/* @vite-ignore */ LLM)) as {
    LLMClient: new (options: object) => ILLMClient;
    LLMConfig: new (init: object) => object;
  };
  return new LLMClient({
    config: new LLMConfig({ model, temperature: 0, maxTokens: 256 }),
    enableLangfuse: false,
  });
}

/** vitest `it` extended with the shared fixtures (Python root conftest). Fixtures are lazy. */
export const test: TestAPI<Fixtures> = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: vitest fixtures must destructure their context.
  testId: async ({}, use) => use(`test-${randomUUID().replaceAll("-", "").slice(0, 12)}`),
  sessionId: async ({ testId }, use) => use(`sess-${testId}`),
  userId: async ({ testId }, use) => use(`user-${testId}`),
  // biome-ignore lint/correctness/noEmptyPattern: vitest fixtures must destructure their context.
  tmpDir: async ({}, use) => {
    const dir = await mkdtemp(join(tmpdir(), "continuum-"));
    try {
      await use(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  // biome-ignore lint/correctness/noEmptyPattern: vitest fixtures must destructure their context.
  container: async ({}, use) => {
    resetContainer();
    await use(getContainer());
    resetContainer();
  },
  realRedis: async ({ skip }, use) => realRedis({ skip }, use),
  realQdrant: async ({ skip }, use) => realQdrant({ skip }, use),
  realMilvus: async ({ skip }, use) => realMilvus({ skip }, use),
  realLlmClient: async ({ skip }, use) => {
    const model = process.env.DEFAULT_LLM_MODEL || "gemini/gemini-2.5-flash";
    const key = llmKeyEnvFor(model);
    if (!process.env[key]) skip(`${key} not set (live LLM test)`);
    await use(await makeRealLlmClient(model));
  },
});
