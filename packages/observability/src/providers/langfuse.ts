// Port of continuum/observability/providers/langfuse.py: ObservabilityProvider over LangfuseClient.
import { getLogger } from "@shyftlabs/continuum-core";
import { ObservabilityConfig, type ObservabilityConfigInput } from "../config.js";
import {
  type CreateDatasetItemOptions,
  type CreateDatasetOptions,
  type CreatePromptOptions,
  type EventOptions,
  type GenerationOptions,
  type GetPromptOptions,
  ObservabilityProvider,
  ProviderCapabilities,
  type ScoreOptions,
  type SpanOptions,
  type TraceOptions,
} from "./base.js";
import { LangfuseClient } from "./langfuse-client.js";

const logger = getLogger("continuum.observability.providers.langfuse");

const SUPPORTED: ReadonlySet<ProviderCapabilities> = new Set(
  Object.values(ProviderCapabilities).filter((c) => c !== ProviderCapabilities.STREAMING),
);

/** Langfuse observability through the provider interface. */
export class LangfuseProvider extends ObservabilityProvider {
  private readonly _client: LangfuseClient;

  /** `config` is an ObservabilityConfig or its snake_case dict; an invalid dict falls back to defaults. */
  constructor(
    name = "langfuse",
    config?: ObservabilityConfig | ObservabilityConfigInput | Record<string, unknown> | null,
  ) {
    let obsConfig: ObservabilityConfig;
    if (config == null) {
      obsConfig = new ObservabilityConfig();
    } else if (config instanceof ObservabilityConfig) {
      obsConfig = config;
    } else {
      try {
        obsConfig = new ObservabilityConfig(config as ObservabilityConfigInput);
      } catch (e) {
        logger.warning("Failed to create ObservabilityConfig from dict: %s", e);
        obsConfig = new ObservabilityConfig();
      }
    }
    super(name, config);
    this._client = new LangfuseClient(obsConfig, true);
    this._enabled = this._client.isEnabled;
  }

  override get isEnabled(): boolean {
    return this._enabled && this._client.isEnabled;
  }

  override enable(): void {
    super.enable();
    if (!this._client.isEnabled) this._client.initialize();
  }

  /** Every capability except STREAMING. */
  supportsFeature(feature: ProviderCapabilities): boolean {
    return SUPPORTED.has(feature);
  }

  trace(name: string, options: TraceOptions = {}): unknown {
    return this.isEnabled ? this._client.trace(name, options) : null;
  }

  span(options: SpanOptions): unknown {
    return this.isEnabled ? this._client.span(options) : null;
  }

  generation(options: GenerationOptions): unknown {
    return this.isEnabled ? this._client.generation(options) : null;
  }

  event(options: EventOptions): unknown {
    return this.isEnabled ? this._client.event(options) : null;
  }

  score(options: ScoreOptions): unknown {
    return this.isEnabled ? this._client.score(options) : null;
  }

  async flush(): Promise<void> {
    await this._client.flush();
  }

  async shutdown(): Promise<void> {
    await this._client.shutdown();
  }

  override async createPrompt(
    name: string,
    prompt: string | Record<string, string>[],
    options: CreatePromptOptions = {},
  ): Promise<unknown> {
    return this.isEnabled ? this._client.createPrompt(name, prompt, options) : null;
  }

  override async getPrompt(name: string, options: GetPromptOptions = {}): Promise<unknown> {
    return this.isEnabled ? this._client.getPrompt(name, options) : null;
  }

  override async createDataset(name: string, options: CreateDatasetOptions = {}): Promise<unknown> {
    return this.isEnabled ? this._client.createDataset(name, options) : null;
  }

  override async getDataset(name: string): Promise<unknown> {
    return this.isEnabled ? this._client.getDataset(name) : null;
  }

  override async createDatasetItem(
    datasetName: string,
    options: CreateDatasetItemOptions,
  ): Promise<unknown> {
    return this.isEnabled ? this._client.createDatasetItem(datasetName, options) : null;
  }

  /** The underlying LangfuseClient. */
  get client(): LangfuseClient {
    return this._client;
  }
}
