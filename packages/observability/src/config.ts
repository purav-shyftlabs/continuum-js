// Port of continuum/observability/config.py: observability settings (spec 06 §3.3).
import { settings } from "@shyftlabs/continuum-core";
import { z } from "zod";

// Defaults are functions, so `settings` is read on every construction (pydantic default_factory).
// shortcut: strict types, no pydantic lax coercion ("true" -> true, "3" -> 3); add z.preprocess
// if configs start arriving as untyped strings.
/** Constructor input: the same snake_case dict Python accepts; unknown keys are ignored. */
export interface ObservabilityConfigInput {
  providers?: string[];
  provider_configs?: Record<string, Record<string, unknown>>;
  enabled?: boolean;
  public_key?: string | null;
  secret_key?: string | null;
  host?: string;
  sample_rate?: number;
  flush_interval?: number;
  flush_at?: number;
  debug?: boolean;
  release?: string | null;
  environment?: string;
  default_tags?: string[];
  default_metadata?: Record<string, unknown>;
}

type Fields = Required<ObservabilityConfigInput>;

const schema: z.ZodType<Fields, z.ZodTypeDef, ObservabilityConfigInput> = z.object({
  providers: z.array(z.string()).default(() => []),
  provider_configs: z.record(z.record(z.unknown())).default(() => ({})),
  enabled: z.boolean().default(() => settings.langfuseEnabled),
  public_key: z
    .string()
    .nullable()
    .default(() => settings.langfusePublicKey),
  secret_key: z
    .string()
    .nullable()
    .default(() => settings.langfuseSecretKey),
  host: z.string().default(() => settings.langfuseHost),
  sample_rate: z
    .number()
    .min(0)
    .max(1)
    .default(() => settings.langfuseSampleRate),
  flush_interval: z
    .number()
    .int()
    .default(() => settings.langfuseFlushInterval),
  flush_at: z
    .number()
    .int()
    .default(() => settings.langfuseFlushAt),
  debug: z.boolean().default(() => settings.langfuseDebug),
  release: z
    .string()
    .nullable()
    .default(() => settings.langfuseRelease),
  environment: z.string().default(() => settings.environment),
  default_tags: z.array(z.string()).default(() => []),
  default_metadata: z.record(z.unknown()).default(() => ({})),
});

/** Options for the `langfuse` npm client (`new Langfuse(...)`), plus `debug` for `.debug()`. */
export interface LangfuseKwargs {
  baseUrl: string;
  /** Milliseconds (the Python config holds seconds). */
  flushInterval: number;
  flushAt: number;
  debug: boolean;
  publicKey?: string;
  secretKey?: string;
  release?: string;
}

/**
 * Configuration for observability and tracing. Invalid input throws a `ZodError` (pydantic
 * `ValidationError`). Langfuse is auto-detected from the legacy fields when `providers` is empty.
 */
export class ObservabilityConfig {
  providers!: string[];
  provider_configs!: Record<string, Record<string, unknown>>;
  enabled!: boolean;
  public_key!: string | null;
  secret_key!: string | null;
  host!: string;
  sample_rate!: number;
  flush_interval!: number;
  flush_at!: number;
  debug!: boolean;
  release!: string | null;
  environment!: string;
  default_tags!: string[];
  default_metadata!: Record<string, unknown>;

  constructor(input: ObservabilityConfigInput = {}) {
    Object.assign(this, schema.parse(input));
  }

  /** True when any listed provider is configured, else when Langfuse's legacy fields are set. */
  isConfigured(): boolean {
    if (this.providers.length > 0) {
      return this.providers.some((p) => this.getProviderConfig(p) !== null);
    }
    return Boolean(this.enabled && this.public_key && this.secret_key);
  }

  /** The provider's config dict, built from the top-level fields for a configured "langfuse". */
  getProviderConfig(providerName: string): Record<string, unknown> | null {
    if (Object.hasOwn(this.provider_configs, providerName)) {
      return this.provider_configs[providerName] as Record<string, unknown>;
    }
    if (providerName === "langfuse" && this.enabled && this.public_key && this.secret_key) {
      return {
        enabled: this.enabled,
        public_key: this.public_key,
        secret_key: this.secret_key,
        host: this.host,
        sample_rate: this.sample_rate,
        flush_interval: this.flush_interval,
        flush_at: this.flush_at,
        debug: this.debug,
        release: this.release,
        environment: this.environment,
        default_tags: this.default_tags,
        default_metadata: this.default_metadata,
      };
    }
    return null;
  }

  /** Langfuse client options; keys and release are included only when truthy (spec 06 §4.2). */
  toLangfuseKwargs(): LangfuseKwargs {
    const kwargs: LangfuseKwargs = {
      baseUrl: this.host,
      flushInterval: this.flush_interval * 1000,
      flushAt: this.flush_at,
      debug: this.debug,
    };
    if (this.public_key) kwargs.publicKey = this.public_key;
    if (this.secret_key) kwargs.secretKey = this.secret_key;
    if (this.release) kwargs.release = this.release;
    return kwargs;
  }

  /** `model_dump(exclude_none=True)`: top-level null fields are dropped, nested values kept. */
  toDict(): Record<string, unknown> {
    return Object.fromEntries(Object.entries(this).filter(([, v]) => v != null));
  }
}
