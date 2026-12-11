// Port of continuum/observability/provider_manager.py: fans every call out to all enabled providers
// (spec 06 §2). Options keep the Python keyword names (snake_case) so call sites port mechanically.
// trace/span/generation/event/score stay sync like the providers; flush, shutdown and the prompt and
// dataset methods are async because the provider methods are (spec 06 §4.2).
import { getLogger, logOpts } from "@shyftlabs/continuum-core";
import {
  type CreateDatasetItemOptions,
  type CreateDatasetOptions,
  type CreatePromptOptions,
  type EventOptions,
  type GenerationOptions,
  type GetPromptOptions,
  type ObservabilityProvider,
  ProviderCapabilities,
  type ScoreOptions,
  type SpanOptions,
  type TraceOptions,
} from "./providers/base.js";
import { getProviderRegistry, type ProviderRegistry } from "./providers/registry.js";

const logger = getLogger("continuum.observability.provider_manager");

type Call<T> = (provider: ObservabilityProvider) => T;

/**
 * Routes observability calls to every registered provider. A failing provider is logged and
 * skipped, so the others keep working.
 */
export class ProviderManager {
  private readonly _registry: ProviderRegistry;

  constructor(registry?: ProviderRegistry | null) {
    this._registry = registry || getProviderRegistry();
  }

  /** True when any provider is enabled. */
  get isEnabled(): boolean {
    return Object.keys(this._registry.getEnabled()).length > 0;
  }

  /** True when at least one enabled provider supports the feature. */
  supportsFeature(feature: ProviderCapabilities): boolean {
    return Object.values(this._registry.getEnabled()).some((p) => p.supportsFeature(feature));
  }

  /** Calls every capable provider and returns the first non-null result, or null. */
  private _fanOut(feature: ProviderCapabilities, what: string, call: Call<unknown>): unknown {
    const results: unknown[] = [];
    for (const [name, provider] of Object.entries(this._registry.getEnabled())) {
      if (!provider.supportsFeature(feature)) continue;
      try {
        const result = call(provider);
        if (result != null) results.push(result);
      } catch (e) {
        logger.warning("Provider %s failed to %s: %s", name, what, e, logOpts({ excInfo: e }));
      }
    }
    return results[0] ?? null;
  }

  /** Async {@link _fanOut}: awaits each capable provider in registry order. */
  private async _fanOutAsync(
    feature: ProviderCapabilities,
    what: string,
    call: Call<Promise<unknown>>,
    stopAtFirst = false,
  ): Promise<unknown> {
    const results: unknown[] = [];
    for (const [name, provider] of Object.entries(this._registry.getEnabled())) {
      if (!provider.supportsFeature(feature)) continue;
      try {
        const result = await call(provider);
        if (result != null) {
          if (stopAtFirst) return result;
          results.push(result);
        }
      } catch (e) {
        logger.warning("Provider %s failed to %s: %s", name, what, e, logOpts({ excInfo: e }));
      }
    }
    return results[0] ?? null;
  }

  trace(name: string, options: TraceOptions = {}): unknown {
    const opts = { public: false, ...options };
    return this._fanOut(ProviderCapabilities.TRACE, "create trace", (p) => p.trace(name, opts));
  }

  span(options: SpanOptions): unknown {
    const opts = { level: "DEFAULT", ...options };
    return this._fanOut(ProviderCapabilities.SPAN, "create span", (p) => p.span(opts));
  }

  generation(options: GenerationOptions): unknown {
    const opts = { level: "DEFAULT", ...options };
    return this._fanOut(ProviderCapabilities.GENERATION, "create generation", (p) =>
      p.generation(opts),
    );
  }

  event(options: EventOptions): unknown {
    const opts = { level: "DEFAULT", ...options };
    return this._fanOut(ProviderCapabilities.EVENT, "create event", (p) => p.event(opts));
  }

  score(options: ScoreOptions): unknown {
    return this._fanOut(ProviderCapabilities.SCORE, "create score", (p) => p.score(options));
  }

  /** Flush the enabled providers in turn; a failure is logged and the rest still run. */
  async flush(): Promise<void> {
    for (const [name, provider] of Object.entries(this._registry.getEnabled())) {
      try {
        await provider.flush();
      } catch (e) {
        logger.warning("Provider %s failed to flush: %s", name, e, logOpts({ excInfo: e }));
      }
    }
  }

  /** Shut down **all** registered providers, enabled or not. */
  async shutdown(): Promise<void> {
    for (const [name, provider] of Object.entries(this._registry.getAll())) {
      try {
        await provider.shutdown();
      } catch (e) {
        logger.warning("Provider %s failed to shutdown: %s", name, e, logOpts({ excInfo: e }));
      }
    }
  }

  createPrompt(
    name: string,
    prompt: string | Record<string, string>[],
    options: CreatePromptOptions = {},
  ): Promise<unknown> {
    const opts = { is_active: true, ...options };
    return this._fanOutAsync(ProviderCapabilities.PROMPT_MANAGEMENT, "create prompt", (p) =>
      p.createPrompt(name, prompt, opts),
    );
  }

  /** The first non-null prompt; later providers are not asked. */
  getPrompt(name: string, options: GetPromptOptions = {}): Promise<unknown> {
    const opts = { cache_ttl_seconds: 60, ...options };
    return this._fanOutAsync(
      ProviderCapabilities.PROMPT_MANAGEMENT,
      "get prompt",
      (p) => p.getPrompt(name, opts),
      true,
    );
  }

  createDataset(name: string, options: CreateDatasetOptions = {}): Promise<unknown> {
    return this._fanOutAsync(ProviderCapabilities.DATASET_MANAGEMENT, "create dataset", (p) =>
      p.createDataset(name, options),
    );
  }

  /** The first non-null dataset; later providers are not asked. */
  getDataset(name: string): Promise<unknown> {
    return this._fanOutAsync(
      ProviderCapabilities.DATASET_MANAGEMENT,
      "get dataset",
      (p) => p.getDataset(name),
      true,
    );
  }

  createDatasetItem(datasetName: string, options: CreateDatasetItemOptions): Promise<unknown> {
    return this._fanOutAsync(ProviderCapabilities.DATASET_MANAGEMENT, "create dataset item", (p) =>
      p.createDatasetItem(datasetName, options),
    );
  }
}

let globalManager: ProviderManager | null = null;

/** The global provider manager (created on first use over the global registry). */
export function getProviderManager(): ProviderManager {
  globalManager ??= new ProviderManager();
  return globalManager;
}

/** Test hook (spec 06 §5.2 patchability rule): replace the global manager; null resets it. */
export function __setForTests(manager: ProviderManager | null): void {
  globalManager = manager;
}
