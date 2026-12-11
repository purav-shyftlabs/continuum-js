// Python mem0 builds its embedder and LLM SDK clients in Memory.__init__, and those clients raise
// when no credential resolves, so Python's Mem0Provider fails at init and the MemoryClient stays
// disabled. mem0ai/oss defaults a missing OpenAI key to "" (which the JS SDK accepts), so without
// this check the TS provider initialised and every call went out with an empty key (401).
import { env } from "@shyftlabs/continuum-core";
import type { Mem0Config } from "@shyftlabs/continuum-memory";

/** The openai-python error for an OpenAI client without a key (Python mem0's message). */
export const OPENAI_MISSING_CREDENTIALS: string =
  "Missing credentials. Please pass an `api_key`, `workload_identity`, `admin_api_key`, or set " +
  "the `OPENAI_API_KEY` or `OPENAI_ADMIN_KEY` environment variable.";

/** The google-genai error for a Gemini client without a key. */
export const GEMINI_MISSING_CREDENTIALS: string =
  "No API key was provided. Please pass a valid API key. Learn how to create an API key at " +
  "https://aistudio.google.com/docs/api-key.";

const apiKey = (block: unknown): unknown =>
  (block as { config?: { api_key?: unknown } } | undefined)?.config?.api_key;

const provider = (block: unknown): string =>
  String((block as { provider?: unknown } | undefined)?.provider ?? "");

// mem0 reads `config.api_key or os.getenv(...)`: an empty string counts as unset.
const geminiKey = (block: unknown): unknown =>
  apiKey(block) || env("GOOGLE_API_KEY") || env("GEMINI_API_KEY");

/**
 * Throw the error Python's mem0 raises at init when the embedder or the fact-extraction LLM has no
 * credential, checked in mem0's construction order (embedder, then LLM). Anthropic's client does
 * not check its key at init, so an Anthropic memory LLM is never rejected here.
 * @throws Error with the provider SDK's message.
 */
export function assertMem0Credentials(config: Mem0Config): void {
  const { embedder, llm } = config as { embedder?: unknown; llm?: unknown };
  const emb = provider(embedder);
  if (emb === "openai" && !(apiKey(embedder) || env("OPENAI_API_KEY"))) {
    throw new Error(OPENAI_MISSING_CREDENTIALS);
  }
  if (emb === "gemini" && !geminiKey(embedder)) throw new Error(GEMINI_MISSING_CREDENTIALS);
  const model = provider(llm);
  if (model === "openai" && !env("OPENROUTER_API_KEY") && !(apiKey(llm) || env("OPENAI_API_KEY"))) {
    throw new Error(OPENAI_MISSING_CREDENTIALS);
  }
  if (model === "gemini" && !geminiKey(llm)) throw new Error(GEMINI_MISSING_CREDENTIALS);
}
