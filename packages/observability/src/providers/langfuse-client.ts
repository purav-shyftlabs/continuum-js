// Port of continuum/observability/providers/langfuse_client.py: a safe wrapper over the Langfuse SDK.
//
// The SDK is the `langfuse` npm v3 package (the low-level client that mirrors Python v2), an optional
// peer. It is imported asynchronously once (`ensureLangfuseLoaded`) or loaded on first initialize;
// `initialize()` stays sync and reads the loaded module (spec 06 §4.2). snake_case options are
// renamed to the SDK's camelCase only here, at the boundary.
import { env, getLogger, logOpts } from "@shyftlabs/continuum-core";
import { ObservabilityConfig } from "../config.js";
import type {
  CreateDatasetItemOptions,
  CreateDatasetOptions,
  CreatePromptOptions,
  EventOptions,
  GenerationOptions,
  GetPromptOptions,
  ScoreOptions,
  SpanOptions,
  TraceOptions,
} from "./base.js";

const logger = getLogger("continuum.observability.providers.langfuse_client");

/** The part of the `langfuse` npm `Langfuse` client this wrapper calls. */
export interface LangfuseSdkClient {
  trace(body: Record<string, unknown>): unknown;
  span(body: Record<string, unknown>): unknown;
  generation(body: Record<string, unknown>): unknown;
  event(body: Record<string, unknown>): unknown;
  score(body: Record<string, unknown>): unknown;
  createPrompt(body: Record<string, unknown>): Promise<unknown>;
  getPrompt(name: string, version?: number, options?: Record<string, unknown>): Promise<unknown>;
  createDataset(body: Record<string, unknown>): Promise<unknown>;
  getDataset(name: string): Promise<unknown>;
  createDatasetItem(body: Record<string, unknown>): Promise<unknown>;
  flushAsync(): Promise<void>;
  shutdownAsync(): Promise<void>;
  debug(enabled?: boolean): void;
}

type LangfuseCtor = new (options: Record<string, unknown>) => LangfuseSdkClient;

// undefined: import not finished; null: package missing.
let sdkCtor: LangfuseCtor | null | undefined;
let loading: Promise<boolean> | undefined;

/** Import the optional `langfuse` package once; resolves to whether it is available. */
export function ensureLangfuseLoaded(): Promise<boolean> {
  loading ??= import("langfuse").then(
    (m) => {
      sdkCtor = (m as unknown as { Langfuse: LangfuseCtor }).Langfuse;
      return true;
    },
    () => {
      sdkCtor = null;
      return false;
    },
  );
  return loading;
}

/** True while the `langfuse` import started by {@link ensureLangfuseLoaded} has not finished. */
export function isLangfuseLoading(): boolean {
  return sdkCtor === undefined;
}

/** Test hook: forget the loaded SDK so the next `ensureLangfuseLoaded()` imports again. */
export function _resetLangfuseLoader(): void {
  sdkCtor = undefined;
  loading = undefined;
}

// TS-only: the SDK (and node:crypto, which it loads) is imported when this module loads only if the
// environment configures Langfuse, as the default config does; a client configured otherwise starts
// the import on its first initialize(), which then reports "still loading" like any initialize()
// before the import settles (initializeObservability defers, observabilityReady() finishes it). A
// process without Langfuse does not pay for the SDK.
if (env("LANGFUSE_PUBLIC_KEY") && env("LANGFUSE_SECRET_KEY")) void ensureLangfuseLoaded();

/** Drop null/undefined keys (Python passes None; the JS SDK would send null). */
function compact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v != null));
}

function pyValueError(message: string): Error {
  return Object.assign(new Error(message), { name: "ValueError" });
}

/** First key present wins; a value that does not convert is skipped (Python extract_by_priority). */
function extract(usage: Record<string, unknown>, keys: string[], int: boolean): number | null {
  for (const key of keys) {
    if (!(key in usage)) continue;
    const value = usage[key];
    if (value == null) return null;
    const n = Number(value);
    if (typeof value === "boolean" || Number.isNaN(n)) continue;
    return int ? Math.trunc(n) + 0 : n; // + 0: Python int(-0.5) is 0, not -0
  }
  return null;
}

const LANGFUSE_USAGE_KEYS = ["input", "output", "total", "unit"];
const OPENAI_USAGE_KEYS = [
  ...["promptTokens", "prompt_tokens", "completionTokens", "completion_tokens"],
  ...["totalTokens", "total_tokens", "inputCost", "input_cost", "outputCost", "output_cost"],
  ...["totalCost", "total_cost"],
];

/** Python v2 `_convert_usage_input`: OpenAI-style token counts become Langfuse usage. */
export function toLangfuseUsage(usage: Record<string, unknown>): Record<string, unknown> {
  if (LANGFUSE_USAGE_KEYS.some((k) => k in usage)) return usage;
  if (!OPENAI_USAGE_KEYS.some((k) => k in usage)) {
    throw pyValueError(
      "Usage object must have either {input, output, total, unit} or {promptTokens, completionTokens, totalTokens}",
    );
  }
  return compact({
    input: extract(usage, ["promptTokens", "prompt_tokens"], true),
    output: extract(usage, ["completionTokens", "completion_tokens"], true),
    total: extract(usage, ["totalTokens", "total_tokens"], true),
    unit: "TOKENS",
    inputCost: extract(usage, ["inputCost", "input_cost"], false),
    outputCost: extract(usage, ["outputCost", "output_cost"], false),
    totalCost: extract(usage, ["totalCost", "total_cost"], false),
  });
}

/**
 * Langfuse auth probe (Python v2 `auth_check`): GET /api/public/projects with Basic auth; true only
 * when the keys see at least one project. Network errors reject.
 */
export async function langfuseAuthCheck(
  host: string,
  publicKey: string,
  secretKey: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await fetch(new URL("/api/public/projects", host), {
    headers: { Authorization: `Basic ${btoa(`${publicKey}:${secretKey}`)}` },
    signal,
  });
  if (!res.ok) return false;
  const body = (await res.json()) as { data?: unknown[] };
  return (body.data?.length ?? 0) > 0;
}

/** Wrapper around the Langfuse client: sampling, default tags/metadata, errors logged not thrown. */
export class LangfuseClient {
  private readonly _config: ObservabilityConfig;
  private _client: LangfuseSdkClient | null = null;
  private _initialized = false;

  constructor(config?: ObservabilityConfig | null, autoInitialize = true) {
    this._config = config || new ObservabilityConfig();
    if (autoInitialize) this.initialize();
  }

  get config(): ObservabilityConfig {
    return this._config;
  }

  /** The underlying `langfuse` npm client, or null. */
  get client(): LangfuseSdkClient | null {
    return this._client;
  }

  get isEnabled(): boolean {
    return this._initialized && this._client !== null;
  }

  /**
   * Create the SDK client once. Not configured or package missing: final (no retry). A constructor
   * error, or the SDK import not having finished yet, leaves it retryable.
   */
  initialize(): boolean {
    if (this._initialized) return this._client !== null;

    if (!this._config.isConfigured()) {
      logger.info("Langfuse not configured. Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY.");
      this._initialized = true;
      return false;
    }
    if (sdkCtor === undefined) {
      void ensureLangfuseLoaded();
      // initializeObservability defers and retries once the import settles (observabilityReady).
      logger.debug("Langfuse package still loading; await ensureLangfuseLoaded() first");
      return false;
    }
    if (sdkCtor === null) {
      logger.error("Langfuse package not installed. Run: npm install langfuse");
      this._initialized = true; // a missing package will not appear later
      return false;
    }
    try {
      const { debug, ...options } = this._config.toLangfuseKwargs();
      // Every option is explicit (the SDK also reads LANGFUSE_* itself). No sampleRate: sampling
      // happens only in shouldSample().
      const client = new sdkCtor({ ...options, enabled: true });
      if (debug) client.debug(true);
      this._client = client;
      this._initialized = true;
      // Never log the keys (test_log_canary).
      logger.debug(
        "Langfuse initialized",
        logOpts({
          extra: {
            host: this._config.host,
            environment: this._config.environment,
            sample_rate: this._config.sample_rate,
          },
        }),
      );
      return true;
    } catch (e) {
      logger.error("Failed to initialize Langfuse: %s", e);
      return false; // transient failures (network, bad creds) can be retried
    }
  }

  /** `Math.random() < sample_rate`; applied only to traces. */
  shouldSample(): boolean {
    return Math.random() < this._config.sample_rate;
  }

  private safe<T>(message: string, fn: (client: LangfuseSdkClient) => T): T | null {
    if (!this.isEnabled) return null;
    try {
      return fn(this._client as LangfuseSdkClient);
    } catch (e) {
      logger.warning(message, e);
      return null;
    }
  }

  private async safeAsync(
    message: string,
    fn: (client: LangfuseSdkClient) => Promise<unknown>,
  ): Promise<unknown> {
    if (!this.isEnabled) return null;
    try {
      return await fn(this._client as LangfuseSdkClient);
    } catch (e) {
      logger.warning(message, e);
      return null;
    }
  }

  /** Create a trace; null when disabled, not sampled or on error. Caller metadata wins. */
  trace(name: string, options: TraceOptions = {}): unknown {
    if (!this.isEnabled) return null;
    if (!this.shouldSample()) {
      logger.debug("Trace '%s' not sampled (rate: %s)", name, this._config.sample_rate);
      return null;
    }
    const tags = [...this._config.default_tags, ...(options.tags ?? [])];
    const metadata = {
      ...this._config.default_metadata,
      environment: this._config.environment,
      ...options.metadata,
    };
    return this.safe("Failed to create trace: %s", (c) =>
      c.trace(
        compact({
          name,
          userId: options.user_id,
          sessionId: options.session_id,
          input: options.input,
          output: options.output,
          metadata,
          tags: tags.length > 0 ? tags : null,
          version: options.version,
          release: this._config.release,
          public: options.public ?? false,
        }),
      ),
    );
  }

  span(options: SpanOptions): unknown {
    return this.safe("Failed to create span: %s", (c) =>
      c.span(
        compact({
          traceId: options.trace_id,
          parentObservationId: options.parent_observation_id,
          name: options.name,
          input: options.input,
          output: options.output,
          metadata: options.metadata,
          level: options.level ?? "DEFAULT",
        }),
      ),
    );
  }

  generation(options: GenerationOptions): unknown {
    return this.safe("Failed to create generation: %s", (c) =>
      c.generation(
        compact({
          traceId: options.trace_id,
          parentObservationId: options.parent_observation_id,
          name: options.name,
          model: options.model,
          modelParameters: options.model_parameters,
          input: options.input,
          output: options.output,
          metadata: options.metadata,
          level: options.level ?? "DEFAULT",
          usage: options.usage == null ? null : toLangfuseUsage(options.usage),
        }),
      ),
    );
  }

  score(options: ScoreOptions): unknown {
    return this.safe("Failed to create score: %s", (c) =>
      c.score(
        compact({
          traceId: options.trace_id,
          observationId: options.observation_id,
          name: options.name,
          value: options.value,
          comment: options.comment,
          dataType: options.data_type,
        }),
      ),
    );
  }

  event(options: EventOptions): unknown {
    return this.safe("Failed to create event: %s", (c) =>
      c.event(
        compact({
          traceId: options.trace_id,
          parentObservationId: options.parent_observation_id,
          name: options.name,
          input: options.input,
          output: options.output,
          metadata: options.metadata,
          level: options.level ?? "DEFAULT",
        }),
      ),
    );
  }

  /** Create or update a prompt; null on error. */
  createPrompt(
    name: string,
    prompt: string | Record<string, string>[],
    options: CreatePromptOptions = {},
  ): Promise<unknown> {
    return this.safeAsync("Failed to create prompt: %s", async (c) => {
      let labels = options.labels ?? null;
      // parity: Python v2 runs `"production" in labels` for is_active (default true), so labels=None
      // raises TypeError, and it always sends type "text", so a chat (list) prompt is rejected.
      if (options.is_active ?? true) {
        if (labels === null) throw new TypeError("argument of type 'NoneType' is not iterable");
        if (!labels.includes("production")) labels = [...labels, "production"];
      }
      if (typeof prompt !== "string") {
        throw pyValueError("For 'text' type, 'prompt' must be a string.");
      }
      return c.createPrompt(
        compact({ name, prompt, labels, config: options.config ?? {}, type: "text" }),
      );
    });
  }

  /** Get a prompt; null on error. */
  getPrompt(name: string, options: GetPromptOptions = {}): Promise<unknown> {
    return this.safeAsync("Failed to get prompt: %s", async (c) => {
      if (options.version != null && options.label != null) {
        throw pyValueError("Cannot specify both version and label at the same time.");
      }
      return c.getPrompt(
        name,
        options.version ?? undefined,
        compact({ label: options.label, cacheTtlSeconds: options.cache_ttl_seconds ?? 60 }),
      );
    });
  }

  createDataset(name: string, options: CreateDatasetOptions = {}): Promise<unknown> {
    return this.safeAsync("Failed to create dataset: %s", (c) =>
      c.createDataset(
        compact({ name, description: options.description, metadata: options.metadata }),
      ),
    );
  }

  getDataset(name: string): Promise<unknown> {
    return this.safeAsync("Failed to get dataset: %s", (c) => c.getDataset(name));
  }

  createDatasetItem(datasetName: string, options: CreateDatasetItemOptions): Promise<unknown> {
    return this.safeAsync("Failed to create dataset item: %s", (c) =>
      c.createDatasetItem(
        compact({
          datasetName,
          input: options.input,
          expectedOutput: options.expected_output,
          metadata: options.metadata,
        }),
      ),
    );
  }

  /** Send pending events; errors are logged. */
  async flush(): Promise<void> {
    if (!this._client) return;
    try {
      await this._client.flushAsync();
    } catch (e) {
      logger.warning("Failed to flush Langfuse: %s", e);
    }
  }

  /** Flush, shut the SDK client down and forget it; `initialize()` may run again afterwards. */
  async shutdown(): Promise<void> {
    await this.flush();
    if (this._client) {
      try {
        await this._client.shutdownAsync();
        logger.info("Langfuse client shutdown complete");
      } catch (e) {
        logger.warning("Failed to shutdown Langfuse: %s", e);
      }
    }
    this._client = null;
    this._initialized = false;
  }

  /** Verify the configured keys against the Langfuse API; false on any failure. */
  async authCheck(): Promise<boolean> {
    if (!this.isEnabled) return false;
    try {
      return await langfuseAuthCheck(
        this._config.host,
        this._config.public_key ?? "",
        this._config.secret_key ?? "",
      );
    } catch (e) {
      logger.warning("Langfuse auth check failed: %s", e);
      return false;
    }
  }
}
