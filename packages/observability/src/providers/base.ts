// Port of continuum/observability/providers/base.py: the provider interface (spec 06 §2).
// Option objects keep the Python keyword names (snake_case) so call sites port mechanically.
// trace/span/generation/event/score stay sync; flush/shutdown and the prompt and dataset methods are
// async because the JS SDK is (spec 06 §4.2, §4.3).
import { getLogger } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.observability.providers.base");

/** Capabilities that providers may support. */
export const ProviderCapabilities = {
  TRACE: "trace",
  SPAN: "span",
  GENERATION: "generation",
  EVENT: "event",
  SCORE: "score",
  PROMPT_MANAGEMENT: "prompt_management",
  DATASET_MANAGEMENT: "dataset_management",
  ERROR_REPORTING: "error_reporting",
  METRICS: "metrics",
  STREAMING: "streaming",
  BATCH_FLUSH: "batch_flush",
} as const;
export type ProviderCapabilities = (typeof ProviderCapabilities)[keyof typeof ProviderCapabilities];

export interface TraceOptions {
  user_id?: string | null;
  session_id?: string | null;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
  tags?: string[] | null;
  version?: string | null;
  public?: boolean;
}

export interface SpanOptions {
  trace_id?: string | null;
  parent_observation_id?: string | null;
  name: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
  /** DEFAULT, DEBUG, WARNING or ERROR (default "DEFAULT"). */
  level?: string;
}

export type EventOptions = SpanOptions;

export interface GenerationOptions extends SpanOptions {
  model?: string | null;
  model_parameters?: Record<string, unknown> | null;
  usage?: Record<string, number> | null;
}

export interface ScoreOptions {
  trace_id: string;
  observation_id?: string | null;
  name: string;
  value: number;
  comment?: string | null;
  data_type?: string | null;
}

export interface CreatePromptOptions {
  config?: Record<string, unknown> | null;
  labels?: string[] | null;
  /** Default true. */
  is_active?: boolean;
}

export interface GetPromptOptions {
  version?: number | null;
  label?: string | null;
  /** Default 60. */
  cache_ttl_seconds?: number;
}

export interface CreateDatasetOptions {
  description?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface CreateDatasetItemOptions {
  input: unknown;
  expected_output?: unknown;
  metadata?: Record<string, unknown> | null;
}

/**
 * Base class for observability providers. Providers degrade gracefully for unsupported features by
 * returning null.
 */
export abstract class ObservabilityProvider {
  name: string;
  /** The raw config as given (it may be an ObservabilityConfig instance). */
  config: object;
  protected _enabled: boolean;

  constructor(name: string, config?: object | null) {
    this.name = name;
    this.config = config || {};
    this._enabled = true;
  }

  /** Whether the provider is enabled and ready to use. */
  get isEnabled(): boolean {
    return this._enabled;
  }

  enable(): void {
    this._enabled = true;
  }

  disable(): void {
    this._enabled = false;
  }

  abstract supportsFeature(feature: ProviderCapabilities): boolean;
  abstract trace(name: string, options?: TraceOptions): unknown;
  abstract span(options: SpanOptions): unknown;
  abstract generation(options: GenerationOptions): unknown;
  abstract event(options: EventOptions): unknown;
  abstract score(options: ScoreOptions): unknown;
  abstract flush(): Promise<void>;
  abstract shutdown(): Promise<void>;

  async createPrompt(
    _name: string,
    _prompt: string | Record<string, string>[],
    _options?: CreatePromptOptions,
  ): Promise<unknown> {
    return this.unsupported(ProviderCapabilities.PROMPT_MANAGEMENT, "prompt");
  }

  async getPrompt(_name: string, _options?: GetPromptOptions): Promise<unknown> {
    return this.unsupported(ProviderCapabilities.PROMPT_MANAGEMENT, "prompt");
  }

  async createDataset(_name: string, _options?: CreateDatasetOptions): Promise<unknown> {
    return this.unsupported(ProviderCapabilities.DATASET_MANAGEMENT, "dataset");
  }

  async getDataset(_name: string): Promise<unknown> {
    return this.unsupported(ProviderCapabilities.DATASET_MANAGEMENT, "dataset");
  }

  async createDatasetItem(
    _datasetName: string,
    _options: CreateDatasetItemOptions,
  ): Promise<unknown> {
    return this.unsupported(ProviderCapabilities.DATASET_MANAGEMENT, "dataset");
  }

  private unsupported(feature: ProviderCapabilities, what: string): null {
    if (!this.supportsFeature(feature)) {
      logger.debug("Provider %s does not support %s management", this.name, what);
    }
    return null;
  }
}
