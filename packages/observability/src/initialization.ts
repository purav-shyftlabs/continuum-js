// Port of continuum/observability/initialization.py: builds and registers providers from config and
// wires the exceptions error-reporter hook.
import { getLogger, logOpts, pyRepr, setErrorReporter } from "@shyftlabs/continuum-core";
import { ObservabilityConfig } from "./config.js";
import { reportError } from "./error-reporter.js";
import { getProviderManager, type ProviderManager } from "./provider-manager.js";
import type { ObservabilityProvider } from "./providers/base.js";
import { LangfuseProvider } from "./providers/langfuse.js";
import { ensureLangfuseLoaded, isLangfuseLoading } from "./providers/langfuse-client.js";
import { getProviderRegistry } from "./providers/registry.js";

const logger = getLogger("continuum.observability.initialization");

type ProviderClass = new (name: string, config: object) => ObservabilityProvider;

// Future providers ("vertex", "datadog") are added here.
const PROVIDER_CLASSES: Record<string, ProviderClass> = { langfuse: LangfuseProvider };

let initialized = false;
// TS-only: the config of a call that ran while the `langfuse` import was still pending.
let deferred: ObservabilityConfig | null = null;

/**
 * Create the configured providers (explicit `providers`, else Langfuse auto-detected from the legacy
 * fields), register them globally, and wire `setErrorReporter(reportError)`. Returns the global
 * manager.
 */
export function initializeObservability(config?: ObservabilityConfig | null): ProviderManager {
  const cfg = config ?? new ObservabilityConfig();
  const registry = getProviderRegistry();
  const manager = getProviderManager();

  for (const providerName of determineProviders(cfg)) {
    try {
      const provider = createProvider(providerName, cfg);
      if (provider?.isEnabled) {
        registry.register(providerName, provider, true);
        if (providerName === "langfuse") deferred = null;
        logger.info("Initialized observability provider: %s", providerName);
      } else if (provider && providerName === "langfuse" && isLangfuseLoading()) {
        // TS-only: the SDK import is async; observabilityReady() retries once it settles.
        deferred = cfg;
        logger.debug("Provider %s deferred until the langfuse package has loaded", providerName);
      } else {
        logger.warning("Provider %s was created but is not enabled", providerName);
      }
    } catch (e) {
      logger.error(
        "Failed to initialize provider %s: %s",
        providerName,
        e,
        logOpts({ excInfo: e }),
      );
    }
  }

  initialized = true;
  try {
    setErrorReporter(reportError);
  } catch {
    // Python swallows a failed hook import
  }
  return manager;
}

function determineProviders(config: ObservabilityConfig): string[] {
  if (config.providers.length > 0) return config.providers;
  if (config.isConfigured() && config.public_key && config.secret_key) return ["langfuse"];
  return [];
}

function createProvider(
  providerName: string,
  config: ObservabilityConfig,
): ObservabilityProvider | null {
  const providerConfig = config.getProviderConfig(providerName);
  if (providerConfig === null) {
    logger.warning("No configuration found for provider %s, skipping", providerName);
    return null;
  }
  const ProviderClass = Object.hasOwn(PROVIDER_CLASSES, providerName)
    ? PROVIDER_CLASSES[providerName]
    : undefined;
  if (!ProviderClass) {
    logger.error(
      "Unknown provider: %s. Available providers: %s",
      providerName,
      pyRepr(Object.keys(PROVIDER_CLASSES)),
    );
    return null;
  }
  try {
    // parity: Langfuse gets the whole ObservabilityConfig, not provider_configs["langfuse"]; an
    // explicit langfuse provider_configs entry only gates getProviderConfig() above.
    return new ProviderClass(providerName, providerName === "langfuse" ? config : providerConfig);
  } catch (e) {
    logger.error("Failed to create provider %s: %s", providerName, e, logOpts({ excInfo: e }));
    return null;
  }
}

/**
 * TS-only: settle a start-up race. The optional `langfuse` package is imported asynchronously, so
 * an `initializeObservability()` that ran before the import finished (an LLMClient or runner built
 * right after static imports) could not create the provider. This awaits the import and re-runs
 * that initialization once; it resolves at once when nothing is pending. A missing package stays
 * missing (no provider, no retry).
 */
export async function observabilityReady(): Promise<void> {
  if (deferred === null) return;
  await ensureLangfuseLoaded();
  const cfg = deferred;
  if (cfg === null) return; // another caller finished the retry meanwhile
  deferred = null;
  initializeObservability(cfg);
}

/** TS-only: true while an initialization waits for the `langfuse` import (see observabilityReady). */
export function isObservabilityDeferred(): boolean {
  return deferred !== null;
}

/** True once {@link initializeObservability} has run. */
export function isInitialized(): boolean {
  return initialized;
}

/** Reset the initialization flag and clear the global registry (mainly for tests). */
export function resetInitialization(): void {
  initialized = false;
  deferred = null;
  getProviderRegistry().clear();
}
