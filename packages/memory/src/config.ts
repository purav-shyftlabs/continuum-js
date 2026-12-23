// Port of continuum/memory/config.py: memory settings and the mem0 config builder.
// Field names stay snake_case so env and admin config map one to one with Python, and
// to_mem0_config() returns the Python-shaped (snake_case) dict; @shyftlabs/continuum-memory-mem0 (05-WP4)
// translates it for the mem0ai npm package. Defaults are read from settings at construction time,
// as pydantic's default_factory does.
import type * as Fs from "node:fs";
import type * as Os from "node:os";
import type * as Path from "node:path";
import { VectorStoreConnector } from "@shyftlabs/continuum-connectors/vector-store";
import { env, nodeBuiltin, settings, ValidationError } from "@shyftlabs/continuum-core";
import { MemoryConfigurationError } from "./exceptions.js";

// OpenAI-family model-name prefixes. mem0's gateway fact-extraction call must pin to one of these:
// OpenAI is the only gateway provider that accepts json_schema + forced tool_choice + both
// temperature and top_p together.
const OPENAI_FAMILY_PREFIXES = ["gpt", "o1", "o3", "o4", "chatgpt"];

/**
 * Pin mem0's gateway fact-extraction model to an OpenAI-family model id: the configured model
 * (provider prefix stripped) when OpenAI-family, else `gpt-4o-mini`. Returns `openai/<model>` so
 * the gateway routes deterministically instead of substituting a tier.
 */
export function _gatewayMemoryModel(model: string): string {
  const bare = model.slice(model.lastIndexOf("/") + 1);
  if (OPENAI_FAMILY_PREFIXES.some((p) => bare.startsWith(p))) return `openai/${bare}`;
  return "openai/gpt-4o-mini";
}

// Loaded when the history path is resolved (Node, Bun, Deno), so edge bundles carry no node:* import.
const fs = (): typeof Fs => nodeBuiltin<typeof Fs>("node:fs");
const os = (): typeof Os => nodeBuiltin<typeof Os>("node:os");
const path = (): typeof Path => nodeBuiltin<typeof Path>("node:path");

/** Platform hooks the history fallback uses; tests replace them (Python patches tempfile/os). */
export const internals: { tmpdir: () => string; getuid: () => number | undefined } = {
  tmpdir: () => os().tmpdir(),
  getuid: () => process.getuid?.(),
};

/**
 * A private, per-uid directory under the system temp dir for the memory-history DB, used when
 * HOME is unwritable (`/nonexistent` in a Docker appuser container). Creates or reuses
 * `<tmp>/continuum-<uid>` with 0700 and refuses it when it is a symlink, not a directory, not
 * owned by us, or group/other-accessible (Bandit B108, CWE-377/59). POSIX only.
 */
export function _secureFallbackHistoryDir(): string {
  const uid = internals.getuid();
  const base = path().join(internals.tmpdir(), `continuum-${uid}`);
  try {
    fs().mkdirSync(base, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const info = fs().lstatSync(base);
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid || info.mode & 0o077) {
    throw new MemoryConfigurationError(
      `Refusing to use insecure memory-history fallback directory ${base}: ` +
        "it must be a non-symlink directory owned by the current user with " +
        "0700 permissions. Set MEMORY_HISTORY_DB_PATH to a writable, private path.",
      { configKey: "history_db_path" },
    );
  }
  return base;
}

/** The fields of {@link MemoryConfig} (Python names and types). */
export interface MemoryConfigFields {
  /** Memory provider to use: 'mem0', 'pinecone', etc. */
  provider: string;
  enabled: boolean;
  vector_store_provider: "qdrant" | "milvus";
  qdrant_host: string;
  qdrant_port: number;
  /** Qdrant API key (cloud deployment). */
  qdrant_api_key: string | null;
  qdrant_collection: string;
  milvus_host: string;
  milvus_port: number;
  /** Full Milvus/Zilliz endpoint URL; overrides milvus_host/milvus_port (needed for TLS). */
  milvus_uri: string | null;
  /** Milvus token (Zilliz Cloud). */
  milvus_token: string | null;
  milvus_collection: string;
  /** LLM model for memory operations (fact extraction, etc.). */
  memory_llm_model: string;
  memory_llm_temperature: number;
  /** 'openai', 'azure_openai', 'huggingface', 'ollama', 'gemini', 'vertexai', 'cohere'. */
  embedder_provider: string;
  embedder_model: string;
  /** Must match the output of the chosen model. */
  embedding_dims: number;
  /** Explicit embedder API key (falls back to provider env vars). */
  embedder_api_key: string | null;
  /** Custom API base URL for self-hosted models, Azure or the gateway. */
  embedder_api_base: string | null;
  /** Path to the SQLite memory-history database. */
  history_db_path: string;
  memory_isolation: "shared" | "user" | "agent" | "conversation";
  /** Default number of memories a search retrieves. */
  search_limit: number;
  /** Search queries longer than this (in characters) are truncated before embedding; null disables. */
  max_query_chars: number | null;
  reranker_enabled: boolean;
  /** Advanced mem0 settings, merged last (shallow). */
  custom_config: Record<string, unknown>;
}

export interface MemoryConfig extends MemoryConfigFields {}

/** Constructor fields of {@link MemoryConfig}; anything omitted comes from settings. */
export type MemoryConfigInit = Partial<MemoryConfigFields>;

/** The mem0 (Python) config dict `to_mem0_config()` returns. */
export type Mem0Config = Record<string, unknown>;

const VECTOR_STORES = ["qdrant", "milvus"];
const ISOLATIONS = ["shared", "user", "agent", "conversation"];

const literal = (field: string, value: unknown, allowed: string[]): void => {
  if (!allowed.includes(value as string)) {
    throw new ValidationError(
      `${field}: Input should be ${allowed.map((a) => `'${a}'`).join(", ")}`,
      { field, value, expected: allowed.join(", ") },
    );
  }
};

const EMBEDDER_ENV: Record<string, string[]> = {
  openai: ["OPENAI_API_KEY"],
  azure_openai: ["AZURE_API_KEY", "AZURE_OPENAI_API_KEY"],
  azure: ["AZURE_API_KEY", "AZURE_OPENAI_API_KEY"],
  huggingface: ["HUGGINGFACE_API_KEY", "HF_TOKEN", "HF_API_KEY"],
  hugging_face: ["HUGGINGFACE_API_KEY", "HF_TOKEN", "HF_API_KEY"],
  hf: ["HUGGINGFACE_API_KEY", "HF_TOKEN", "HF_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  vertexai: ["GOOGLE_APPLICATION_CREDENTIALS"],
  vertex_ai: ["GOOGLE_APPLICATION_CREDENTIALS"],
  ollama: [], // local, no API key needed
};

/**
 * Configuration for long-term memory. Mutable, like the pydantic model. The vector-store fields
 * satisfy the connectors package's `VectorStoreSettings`.
 * @throws ValidationError for a `vector_store_provider` or `memory_isolation` outside its literals.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the constructor assigns every interface field
export class MemoryConfig {
  constructor(init: MemoryConfigInit = {}) {
    const s = settings;
    const defaults: MemoryConfigFields = {
      provider: "mem0",
      enabled: s.memoryEnabled,
      vector_store_provider: s.vectorStoreProvider,
      qdrant_host: s.qdrantHost,
      qdrant_port: s.qdrantPort,
      qdrant_api_key: s.qdrantApiKey,
      qdrant_collection: s.qdrantCollection,
      milvus_host: s.milvusHost,
      milvus_port: s.milvusPort,
      milvus_uri: s.milvusUri,
      milvus_token: s.milvusToken,
      milvus_collection: s.milvusCollection,
      memory_llm_model: s.memoryLlmModel,
      memory_llm_temperature: s.memoryLlmTemperature,
      embedder_provider: s.embedderProvider,
      embedder_model: s.embedderModel,
      embedding_dims: s.embeddingDims,
      embedder_api_key: s.embedderApiKey,
      embedder_api_base: s.embedderApiBase,
      history_db_path: s.memoryHistoryDbPath,
      memory_isolation: s.memoryIsolation,
      search_limit: s.memorySearchLimit,
      max_query_chars: s.memoryMaxQueryChars,
      reranker_enabled: false,
      custom_config: {},
    };
    // An explicit null is a value (e.g. max_query_chars=None disables truncation); undefined is not.
    for (const [k, v] of Object.entries(init)) {
      if (v !== undefined) (defaults as unknown as Record<string, unknown>)[k] = v;
    }
    literal("vector_store_provider", defaults.vector_store_provider, VECTOR_STORES);
    literal("memory_isolation", defaults.memory_isolation, ISOLATIONS);
    Object.assign(this, defaults);
  }

  /** Whether memory is configured with the basic requirements. */
  is_configured(): boolean {
    if (
      !(this.enabled && this.memory_llm_model && this.embedder_model && this.embedding_dims > 0)
    ) {
      return false;
    }
    if (this.vector_store_provider === "milvus")
      return Boolean(this.milvus_uri || this.milvus_host);
    return Boolean(this.qdrant_host);
  }

  /**
   * The embedder API key: the explicit key, then the gateway key (only when `embedder_api_base`
   * routes embeddings through it), then the provider's env vars in order; null otherwise.
   */
  _get_embedder_api_key(): string | null {
    if (this.embedder_api_key) return this.embedder_api_key;
    if (this.embedder_api_base && settings.smartGatewayApiKey) return settings.smartGatewayApiKey;
    const provider = this.embedder_provider.toLowerCase();
    // Own keys only: "constructor" or "__proto__" must not reach Object.prototype.
    for (const name of Object.hasOwn(EMBEDDER_ENV, provider)
      ? (EMBEDDER_ENV[provider] ?? [])
      : []) {
      const key = env(name);
      if (key) return key;
    }
    return null;
  }

  /**
   * mem0's `llm` block for fact extraction. With the Smart Gateway configured it routes through the
   * gateway pinned to an OpenAI-family model (`auto/<tier>` could land on a provider that rejects
   * mem0's call shape); otherwise the provider is picked from the model name.
   */
  _build_llm_config(): Record<string, unknown> {
    const model = this.memory_llm_model;
    const temperature = this.memory_llm_temperature;
    if (settings.smartGatewayUrl && settings.smartGatewayApiKey) {
      return {
        provider: "openai",
        config: {
          model: _gatewayMemoryModel(model),
          temperature,
          api_key: settings.smartGatewayApiKey,
          openai_base_url: settings.smartGatewayUrl,
        },
      };
    }
    if (model.startsWith("gemini/") || model.startsWith("gemini-")) {
      const name = model.startsWith("gemini/") ? model.slice("gemini/".length) : model;
      return {
        provider: "gemini",
        config: { model: name, temperature, api_key: env("GEMINI_API_KEY") ?? "" },
      };
    }
    if (model.startsWith("claude")) {
      return {
        provider: "anthropic",
        config: { model, temperature, api_key: env("ANTHROPIC_API_KEY") ?? "" },
      };
    }
    // Default: OpenAI (gpt-* or any unrecognized model).
    return {
      provider: "openai",
      config: { model, temperature, api_key: env("OPENAI_API_KEY") ?? "" },
    };
  }

  /**
   * mem0's embedder `[provider, config]`.
   * @throws MemoryConfigurationError for an unsupported embedder provider.
   */
  _build_embedder_config(): [string, Record<string, unknown>] {
    const provider = this.embedder_provider.toLowerCase();
    const config: Record<string, unknown> = {
      model: this.embedder_model,
      embedding_dims: this.embedding_dims,
    };
    const apiKey = this._get_embedder_api_key();
    const withKey = (): void => {
      if (apiKey) config.api_key = apiKey;
    };

    if (provider === "openai") {
      withKey();
      // The gateway expects "<provider>/<model>"; direct OpenAI rejects a prefix. Either stored
      // form works in both modes, so only EMBEDDER_API_BASE needs toggling.
      const model = config.model as string;
      if (this.embedder_api_base) {
        if (!model.includes("/")) config.model = `openai/${model}`;
        config.openai_base_url = this.embedder_api_base;
      } else if (model.startsWith("openai/")) {
        config.model = model.slice(model.indexOf("/") + 1);
      }
      return ["openai", config];
    }
    if (provider === "azure_openai" || provider === "azure") {
      withKey();
      const azure: Record<string, unknown> = {};
      if (this.embedder_api_base) azure.azure_endpoint = this.embedder_api_base;
      azure.api_version = env("AZURE_API_VERSION") ?? "2024-02-15-preview";
      config.azure_kwargs = azure;
      return ["azure_openai", config];
    }
    if (provider === "huggingface" || provider === "hugging_face" || provider === "hf") {
      withKey();
      return ["huggingface", config];
    }
    if (provider === "ollama") {
      config.ollama_base_url =
        this.embedder_api_base || (env("OLLAMA_HOST") ?? "http://localhost:11434");
      return ["ollama", config];
    }
    if (provider === "gemini") {
      withKey();
      return ["gemini", config];
    }
    if (provider === "vertexai" || provider === "vertex_ai") {
      const credentials = env("GOOGLE_APPLICATION_CREDENTIALS");
      if (credentials) config.vertex_credentials_json = credentials;
      const project = env("VERTEX_PROJECT") ?? env("GOOGLE_PROJECT");
      if (project) config.project_id = project;
      config.location = env("VERTEX_LOCATION") ?? "us-central1";
      return ["vertexai", config];
    }
    if (provider === "cohere") {
      withKey();
      return ["cohere", config];
    }
    throw new MemoryConfigurationError(
      `Unsupported embedder provider: ${this.embedder_provider}. ` +
        "Supported: openai, azure_openai, huggingface, ollama, gemini, vertexai, cohere",
      { configKey: "embedder_provider" },
    );
  }

  /**
   * The mem0 `Memory.from_config()` dict (Python shape). Expands `~` in the history path, swaps an
   * unwritable `/nonexistent` home for the private per-uid fallback, and creates the parent dir.
   * @throws MemoryConfigurationError for an unsupported embedder or an insecure fallback dir.
   * @throws InsecureConfigurationError for a remote vector store without a strong credential.
   */
  to_mem0_config(): Mem0Config {
    let historyPath = expandUser(this.history_db_path);
    if (historyPath.startsWith("/nonexistent")) {
      historyPath = path().join(_secureFallbackHistoryDir(), "orchestrator_memory_history.db");
    }
    fs().mkdirSync(path().dirname(historyPath), { recursive: true });

    const [embedderProvider, embedderConfig] = this._build_embedder_config();
    // The connector is the single source of truth for the vector-store connection.
    const vectorStore = new VectorStoreConnector(this).toMem0Block();

    const config: Mem0Config = {
      version: "v1.1",
      llm: this._build_llm_config(),
      embedder: { provider: embedderProvider, config: embedderConfig },
      vector_store: vectorStore,
      history_db_path: historyPath,
    };
    if (this.reranker_enabled) config.reranker = { provider: "cohere", config: {} };
    Object.assign(config, this.custom_config);
    return config;
  }
}

// Python os.path.expanduser for the forms a config path uses: "~" and "~/...".
// shortcut: "~user" is left as is; add a passwd lookup if a deployment needs it.
function expandUser(path: string): string {
  if (path !== "~" && !path.startsWith("~/")) return path;
  const home = env("HOME") || os().homedir();
  return home.replace(/\/+$/, "") + path.slice(1) || "/";
}
