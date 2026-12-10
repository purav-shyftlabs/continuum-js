// Port of continuum/config.py: global settings read from the environment (spec 03 section 3.6).
// One table entry per Python field, in declaration order: [annotation, default, Literal choices].
// TS property = camelCase of the field, env var = the field in UPPER_SNAKE. The table is checked
// against the real pydantic model by conformance/fixtures/settings/fields.json.

import { z } from "zod";
import { env, envRecord } from "../compat/env.js";
import { pyFloatRepr, pyRepr, pyReprStr } from "../compat/py-repr.js";
import { ConfigurationError } from "../exceptions/index.js";
import { rawLogger } from "../logging/logger.js";
import { maskValue } from "../utils/secrets.js";
import { envSchema, type FieldKind } from "./env.js";

/** Every Settings field: `snake_name: [annotation, default, choices?]`. */
export const SETTINGS_FIELDS = {
  openai_api_key: ["str | None", null],
  openai_organization: ["str | None", null],
  hf_api_key: ["str | None", null],
  gemini_api_key: ["str | None", null],
  google_application_credentials: ["str | None", null],
  vertex_project: ["str | None", null],
  vertex_location: ["str | None", null],
  anthropic_api_key: ["str | None", null],
  azure_api_key: ["str | None", null],
  azure_api_base: ["str | None", null],
  azure_api_version: ["str | None", null],
  default_llm_model: ["str", "gpt-4o-mini"],
  anthropic_default_model: ["str", "claude-haiku-4-5"],
  gemini_default_model: ["str", "gemini/gemini-2.5-flash"],
  fallback_llm_model: ["str", "gemini/gemini-1.5-flash"],
  default_llm_temperature: ["float", 0.7],
  default_llm_max_tokens: ["int", 4096],
  llm_request_timeout: ["int", 60],
  llm_max_retries: ["int", 3],
  llm_enable_fallback: ["bool", true],
  langfuse_enabled: ["bool", true],
  langfuse_public_key: ["str | None", null],
  langfuse_secret_key: ["str | None", null],
  langfuse_host: ["str", "http://localhost:3000"],
  langfuse_sample_rate: ["float", 1.0],
  langfuse_flush_interval: ["int", 1],
  langfuse_flush_at: ["int", 15],
  langfuse_debug: ["bool", false],
  langfuse_release: ["str | None", null],
  environment: ["str", "development"],
  log_level: ["Literal", "INFO", ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]],
  log_prompt_content: ["bool", false],
  mcp_on_unreviewed: ["Literal", "block", ["block", "warn", "allow"]],
  mcp_on_drift: ["Literal", "warn", ["block", "warn", "allow"]],
  smart_gateway_url: ["str | None", null],
  smart_gateway_api_key: ["str | None", null],
  smart_gateway_default_mode: ["str", "modest"],
  system_one_backend: ["str | None", null],
  system_one_disabled: ["bool", false],
  system_one_timeout_seconds: ["float", 10.0],
  typesafe_api_key: ["str | None", null],
  typesafe_base_url: ["str", "https://api.typesafe.ai"],
  openrouter_api_key: ["str | None", null],
  openrouter_base_url: ["str", "https://openrouter.ai/api"],
  smart_layer_enabled: ["bool", true],
  llm_route_tier_classifier: ["str | None", null],
  llm_route_router_model: ["str | None", null],
  llm_route_router_api_base: ["str | None", null],
  llm_route_router_api_key: ["str | None", null],
  llm_route_force_completion_model: ["str | None", null],
  llm_route_local_router_api_base: ["str | None", null],
  llm_route_local_router_api_key: ["str | None", null],
  llm_route_local_router_model: ["str | None", null],
  llm_route_tier_classifier_heuristic_shortcut: ["bool | None", null],
  memory_enabled: ["bool", true],
  vector_store_provider: ["Literal", "milvus", ["qdrant", "milvus"]],
  qdrant_host: ["str", "localhost"],
  qdrant_port: ["int", 6333],
  qdrant_api_key: ["str | None", null],
  qdrant_collection: ["str", "orchestrator_memories"],
  milvus_host: ["str", "localhost"],
  milvus_port: ["int", 19530],
  milvus_uri: ["str | None", null],
  milvus_token: ["str | None", null],
  milvus_collection: ["str", "orchestrator_memories"],
  memory_llm_model: ["str", "gpt-4o-mini"],
  memory_llm_temperature: ["float", 0.1],
  embedder_provider: ["str", "openai"],
  embedder_model: ["str", "text-embedding-3-small"],
  embedding_dims: ["int", 1536],
  embedder_api_key: ["str | None", null],
  embedder_api_base: ["str | None", null],
  memory_history_db_path: ["str", "~/.orchestrator/memory_history.db"],
  memory_isolation: ["Literal", "user", ["shared", "user", "agent", "conversation"]],
  memory_search_limit: ["int", 5],
  memory_max_query_chars: ["int | None", 8000],
  session_enabled: ["bool", true],
  session_redis_host: ["str", "localhost"],
  session_redis_port: ["int", 6380],
  session_redis_password: ["str | None", null],
  session_redis_db: ["int", 0],
  session_redis_ssl: ["bool", false],
  session_redis_ssl_cert_reqs: ["str | None", null],
  session_redis_ssl_ca_certs: ["str | None", null],
  session_redis_max_connections: ["int", 10],
  session_ttl_seconds: ["int", 604800],
  session_max_messages: ["int", 1000],
  session_key_prefix: ["str", "orchestrator:session"],
  session_memory_write_mode: ["Literal", "background", ["sync", "background"]],
  session_fallback_mode: ["Literal", "degrade", ["degrade", "fail"]],
  session_ownership: ["Literal", "enforce", ["open", "audit", "enforce"]],
  session_require_principal: ["bool", false],
  session_hash_ids: ["bool", false],
  session_id_secret: ["str | None", null],
  context_management_enabled: ["bool", true],
  context_compression_threshold: ["float", 0.8],
  context_summarization_model: ["str", "gpt-4o-mini"],
  context_summarization_temperature: ["float", 0.1],
  context_summarization_timeout: ["int", 30],
  context_summarization_max_retries: ["int", 2],
  context_keep_recent_messages: ["int", 10],
  context_enable_caching: ["bool", true],
  context_cache_ttl_seconds: ["int", 3600],
  headroom_enabled: ["bool", false],
  headroom_mode: ["Literal", "local", ["endpoint", "local"]],
  headroom_api_base: ["str", "http://127.0.0.1:8787"],
  headroom_api_key: ["str | None", null],
  headroom_fail_open: ["bool", true],
  headroom_timeout_seconds: ["float", 30.0],
  headroom_kompress_local: ["bool", false],
  headroom_kompress_execution_timeout_ms: ["int", 5000],
  headroom_context_threshold: ["float", 0.92],
  untrusted_tool_content_hardening: ["bool", true],
  temporal_enabled: ["bool", false],
  temporal_host: ["str", "localhost:7233"],
  temporal_namespace: ["str", "default"],
  temporal_tls: ["bool", false],
  temporal_api_key: ["str | None", null],
  temporal_task_queue: ["str", "orchestrator-agents"],
  temporal_enable_human_in_loop: ["bool", true],
  temporal_approval_timeout_seconds: ["int", 86400],
  temporal_workflow_execution_timeout: ["int", 604800],
  temporal_activity_start_to_close_timeout: ["int", 300],
  temporal_activity_retry_max_attempts: ["int", 3],
  decision_trace_enabled: ["bool", false],
  decision_trace_detail: ["Literal", "full", ["off", "full"]],
  decision_trace_store: ["Literal", "redis", ["redis", "memory", "null"]],
  decision_trace_ttl_days: ["int", 14],
  decision_trace_checkpoint: ["bool", false],
  persist_run_state: ["bool", false],
  shared_services_enabled: ["bool", true],
} as const;

type Fields = typeof SETTINGS_FIELDS;
type Camel<S extends string> = S extends `${infer H}_${infer T}`
  ? `${H}${Capitalize<Camel<T>>}`
  : S;
type Value<F> = F extends readonly ["Literal", unknown, readonly (infer C)[]]
  ? C
  : F extends readonly ["str", ...unknown[]]
    ? string
    : F extends readonly ["str | None", ...unknown[]]
      ? string | null
      : F extends readonly ["int" | "float", ...unknown[]]
        ? number
        : F extends readonly ["int | None", ...unknown[]]
          ? number | null
          : F extends readonly ["bool", ...unknown[]]
            ? boolean
            : boolean | null;

/** The settings values, camelCase. */
export type SettingsValues = {
  -readonly [K in keyof Fields as Camel<K & string>]: Value<Fields[K]>;
};

type Entry = readonly [string, FieldKind, unknown, readonly string[] | undefined];
const toCamel = (s: string): string => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
// [snake, kind, default, choices] in declaration order.
const ENTRIES: readonly Entry[] = Object.entries(SETTINGS_FIELDS).map(
  ([name, [kind, def, choices]]: [string, readonly unknown[]]) =>
    [name, kind as FieldKind, def, choices as readonly string[] | undefined] as const,
);
const SCHEMA = z.object(
  Object.fromEntries(
    ENTRIES.map(([name, kind, , choices]) => [name, envSchema(kind, choices).optional()]),
  ),
);

/** pydantic-settings lookup is case-insensitive: the UPPER name, then the field name. */
function readEnv(name: string, source: (key: string) => string | undefined): string | undefined {
  return source(name.toUpperCase()) ?? source(name);
}

/** pydantic-settings `case_sensitive=False`: a lowercase-keyed view, the last casing wins. */
function lowercased(
  vars: Readonly<Record<string, string | undefined>>,
): (key: string) => string | undefined {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) lower.set(k.toLowerCase(), v);
  return (key) => lower.get(key.toLowerCase());
}

/**
 * Pick the default chat model from whatever provider is actually configured (TL-65). An explicit
 * DEFAULT_LLM_MODEL always wins; nothing configured falls back to gpt-4o-mini.
 */
export function _resolveDefaultModel(
  explicit: string | null | undefined,
  o: {
    hasOpenai: boolean;
    hasAnthropic: boolean;
    hasGemini: boolean;
    anthropicModel: string;
    geminiModel: string;
  },
): string {
  if (explicit) return explicit;
  if (o.hasOpenai) return "gpt-4o-mini";
  if (o.hasAnthropic) return o.anthropicModel;
  if (o.hasGemini) return o.geminiModel;
  return "gpt-4o-mini";
}

/** Resolve the effective Milvus/Zilliz URI: MILVUS_URI wins, a host with a scheme is used verbatim. */
export function resolveMilvusUri(
  uri: string | null | undefined,
  host: string,
  port: number,
): string {
  if (uri) return uri;
  if (host.includes("://")) {
    rawLogger("continuum.config").warning(
      "MILVUS_HOST=%r contains a URL scheme; using it as the full URI and ignoring MILVUS_PORT. Set MILVUS_URI instead to make this explicit.",
      host,
    );
    return host;
  }
  return `http://${host}:${port}`;
}

/** Options for `new Settings(init, options)`. */
export interface SettingsOptions {
  /** Env lookup (default: the runtime env, see `configureEnv`). */
  env?: (name: string) => string | undefined;
}

// The fields come from SETTINGS_FIELDS; the constructor assigns every one.
export interface Settings extends SettingsValues {}

/**
 * Global settings loaded from environment variables. Mutable: tests and runtime code assign fields
 * (`settings.headroomEnabled = true`), and every consumer reads a field at call time.
 * `init` values win over the env and count as explicitly set, as pydantic init kwargs do.
 * An invalid bool, int, float or Literal value throws `ConfigurationError`.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the constructor assigns every interface field
export class Settings {
  constructor(init: Partial<SettingsValues> = {}, options: SettingsOptions = {}) {
    // An injected lookup cannot be listed, so it gets the UPPER-then-field-name lookup only.
    const all = options.env ? undefined : envRecord();
    const source = options.env ?? (all ? lowercased(all) : env);
    const raw: Record<string, string> = {};
    for (const [name] of ENTRIES) {
      const v = readEnv(name, source);
      if (v !== undefined) raw[name] = v;
    }
    const result = SCHEMA.safeParse(raw);
    if (!result.success) {
      const issues = result.error.issues;
      throw new ConfigurationError(
        issues.map((i) => `${String(i.path[0]).toUpperCase()}: ${i.message}`).join("; "),
        { configKey: String(issues[0]?.path[0] ?? "").toUpperCase() },
      );
    }
    const parsed = result.data as Record<string, unknown>;
    const self = this as unknown as Record<string, unknown>;
    const fieldsSet = new Set<string>();
    for (const [name, , def] of ENTRIES) {
      const key = toCamel(name);
      if (Object.hasOwn(init, key)) {
        self[key] = (init as Record<string, unknown>)[key];
        fieldsSet.add(name);
      } else if (parsed[name] !== undefined) {
        self[key] = parsed[name];
        fieldsSet.add(name);
      } else {
        self[key] = def;
      }
    }
    // Provider-aware defaults (the pydantic after-validator).
    this.defaultLlmModel = _resolveDefaultModel(
      fieldsSet.has("default_llm_model") ? this.defaultLlmModel : null,
      {
        hasOpenai: Boolean(this.openaiApiKey),
        hasAnthropic: Boolean(this.anthropicApiKey),
        hasGemini: Boolean(this.geminiApiKey),
        anthropicModel: this.anthropicDefaultModel,
        geminiModel: this.geminiDefaultModel,
      },
    );
    if (!fieldsSet.has("memory_llm_model")) this.memoryLlmModel = this.defaultLlmModel;
    if (!fieldsSet.has("context_summarization_model")) {
      this.contextSummarizationModel = this.defaultLlmModel;
    }
  }

  /** Python `repr(settings)`: every field in declaration order, secrets masked. */
  repr(): string {
    const self = this as unknown as Record<string, unknown>;
    const parts = ENTRIES.map(([name, kind]) => {
      const v = self[toCamel(name)];
      if (typeof v === "string" && SECRET_PARTS.some((s) => name.includes(s))) {
        return `${name}=${pyReprStr(maskValue(v))}`;
      }
      return `${name}=${kind === "float" && typeof v === "number" ? pyFloatRepr(v) : pyRepr(v)}`;
    });
    return `Settings(${parts.join(", ")})`;
  }

  /** The values with every secret field masked (safe to serialise). */
  toJSON(): Record<string, unknown> {
    const self = this as unknown as Record<string, unknown>;
    return Object.fromEntries(
      ENTRIES.map(([name]) => {
        const v = self[toCamel(name)];
        const secret = typeof v === "string" && SECRET_PARTS.some((s) => name.includes(s));
        return [toCamel(name), secret ? maskValue(v) : v];
      }),
    );
  }

  /** Same as `repr()`. */
  toString(): string {
    return this.repr();
  }
}

// util.inspect / console.log render the masked repr.
Object.defineProperty(Settings.prototype, Symbol.for("nodejs.util.inspect.custom"), {
  value(this: Settings): string {
    return this.repr();
  },
});

const SECRET_PARTS = ["_key", "_secret", "_password", "api_key"];

/** Load `.env` from the working directory once, never overriding set variables (Node, Bun, Deno). */
let dotenvLoaded = false;
function loadDotenv(): void {
  if (dotenvLoaded) return;
  dotenvLoaded = true;
  try {
    (globalThis as { process?: { loadEnvFile?: (path?: string) => void } }).process?.loadEnvFile?.(
      ".env",
    );
  } catch {
    // no .env (or no fs on this runtime): nothing to load
  }
}

let cached: Settings | null = null;

/** Get the cached settings instance (loads `.env` first, like Python's import-time load_dotenv). */
export function getSettings(): Settings {
  if (cached) return cached;
  loadDotenv();
  cached = new Settings();
  return cached;
}

/** Global settings instance. */
export const settings: Settings = getSettings();

/** Re-read the env into the same `settings` object (Python `get_settings.cache_clear()` for tests). */
export function resetSettings(): Settings {
  const fresh = new Settings();
  for (const k of Object.keys(settings)) delete (settings as unknown as Record<string, unknown>)[k];
  return Object.assign(settings, fresh);
}
