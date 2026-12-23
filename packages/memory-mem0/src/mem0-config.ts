// Translates the Python-shaped mem0 dict from `MemoryConfig.to_mem0_config()` into the config
// mem0ai/oss (TS) reads (spec 05 §4.6). The mapping was read from mem0ai 3.3.1's ConfigManager and
// factories (plan/spikes/SPIKE-mem0.md §c).
import { env, getLogger, isPlainObject } from "@shyftlabs/continuum-core";
import { type Mem0Config, MemoryConfigurationError } from "@shyftlabs/continuum-memory";

const logger = getLogger("continuum.memory.providers.mem0");

/** Providers mem0ai 3.3.1 can build for each block Continuum emits. */
const SUPPORTED: Readonly<Record<string, readonly string[]>> = {
  llm: ["openai", "gemini", "anthropic"],
  embedder: ["openai", "azure_openai", "huggingface", "ollama", "gemini", "vertexai"],
  vector_store: ["qdrant", "milvus"],
  reranker: ["cohere"],
};

const CONFIG_KEY: Readonly<Record<string, string>> = {
  llm: "memory_llm_model",
  embedder: "embedder_provider",
  vector_store: "vector_store_provider",
  reranker: "reranker_enabled",
};

/** Keys whose mem0-TS name is not plain camelCase. */
const RENAMES: Readonly<Record<string, string>> = {
  openai_base_url: "baseURL",
  ollama_base_url: "url",
  project_id: "googleProjectId",
};

const camel = (key: string): string =>
  RENAMES[key] ?? key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function camelKeys(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "azure_kwargs" && isPlainObject(v)) {
      const { azure_endpoint, api_version, ...rest } = v as Record<string, unknown>;
      out.modelProperties = {
        ...camelKeys(rest),
        endpoint: azure_endpoint,
        apiVersion: api_version,
      };
    } else {
      out[camel(k)] = v;
    }
  }
  return out;
}

/**
 * The mem0ai/oss config for a Python-shaped mem0 dict: snake_case keys become camelCase at the top
 * level and inside each provider `config`. Does not touch the input. An OpenAI `llm` block with no
 * base URL takes `OPENAI_BASE_URL` (else `OPENAI_API_BASE`) from the environment, as Python's mem0
 * does: mem0ai/oss's OpenAI LLM would otherwise always call api.openai.com.
 * @throws MemoryConfigurationError for a provider mem0ai/oss does not ship.
 */
export function toMem0TsConfig(pyConfig: Mem0Config): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(pyConfig)) {
    if (key in SUPPORTED && isPlainObject(value)) {
      const block = value as { provider?: unknown; config?: unknown };
      const provider = String(block.provider ?? "").toLowerCase();
      if (!SUPPORTED[key]?.includes(provider)) {
        const what = key.replace("_", " ");
        throw new MemoryConfigurationError(
          `Unsupported ${what} provider in the TypeScript mem0 provider: ${String(block.provider)}`,
          { configKey: CONFIG_KEY[key] ?? key },
        );
      }
      const config = camelKeys(isPlainObject(block.config) ? block.config : {});
      // mem0-TS sizes Qdrant collections from `dimension`; Milvus reads `embeddingModelDims`.
      if (key === "vector_store" && config.embeddingModelDims !== undefined) {
        config.dimension ??= config.embeddingModelDims;
      }
      if (key === "llm" && provider === "openai" && config.baseURL == null) {
        const base = env("OPENAI_BASE_URL") || env("OPENAI_API_BASE");
        if (base) config.baseURL = base;
      }
      out[camel(key)] = { ...block, provider, config };
    } else {
      out[camel(key)] = value;
    }
  }
  return out;
}

/**
 * TS-only: mem0's default history store is SQLite through `better-sqlite3`, a Node addon that Bun and
 * Deno cannot load, so mem0 failed to start there. On those runtimes the history goes to mem0's
 * in-memory store instead: `history()` works for the life of the process and is not persisted.
 */
export function withRuntimeHistoryStore(
  config: Record<string, unknown>,
  g: { Bun?: unknown; Deno?: unknown } = globalThis as { Bun?: unknown; Deno?: unknown },
): Record<string, unknown> {
  if (g.Bun === undefined && g.Deno === undefined) return config;
  if (config.historyStore !== undefined || config.disableHistory === true) return config;
  // Debug, not warning: Python logs nothing here (the golden log vectors stay identical).
  logger.debug(
    "mem0 memory history is kept in memory on %s (better-sqlite3 is Node-only): history() is not persisted",
    g.Bun !== undefined ? "Bun" : "Deno",
  );
  return { ...config, historyStore: { provider: "memory", config: {} } };
}
