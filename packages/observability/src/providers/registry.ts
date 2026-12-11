// Port of continuum/observability/providers/registry.py: named provider registry plus a global one.
import { getLogger } from "@shyftlabs/continuum-core";
import type { ObservabilityProvider } from "./base.js";

const logger = getLogger("continuum.observability.providers.registry");

/** Registry of observability providers, in registration order. */
export class ProviderRegistry {
  private readonly providers = new Map<string, ObservabilityProvider>();

  /** Register a provider; throws (Python ValueError) when the name exists and `overwrite` is false. */
  register(name: string, provider: ObservabilityProvider, overwrite = false): void {
    if (this.providers.has(name) && !overwrite) {
      throw Object.assign(
        new Error(`Provider '${name}' already registered. Use overwrite=True to replace.`),
        { name: "ValueError" },
      );
    }
    this.providers.set(name, provider);
    logger.debug("Registered observability provider: %s", name);
  }

  /** Remove a provider; returns it, or null when it was not registered. */
  unregister(name: string): ObservabilityProvider | null {
    const provider = this.providers.get(name) ?? null;
    this.providers.delete(name);
    if (provider) logger.debug("Unregistered observability provider: %s", name);
    return provider;
  }

  get(name: string): ObservabilityProvider | null {
    return this.providers.get(name) ?? null;
  }

  /** A copy of all registered providers. */
  getAll(): Record<string, ObservabilityProvider> {
    return Object.fromEntries(this.providers);
  }

  /** The providers whose `isEnabled` is true. */
  getEnabled(): Record<string, ObservabilityProvider> {
    return Object.fromEntries([...this.providers].filter(([, p]) => p.isEnabled));
  }

  clear(): void {
    this.providers.clear();
    logger.debug("Cleared all observability providers");
  }

  /** Shut down every provider in turn; a failure is logged and the rest still run. */
  async shutdownAll(): Promise<void> {
    for (const [name, provider] of [...this.providers]) {
      try {
        await provider.shutdown();
        logger.debug("Shutdown provider: %s", name);
      } catch (e) {
        logger.warning("Error shutting down provider %s: %s", name, e);
      }
    }
  }

  /** Flush every provider in turn; a failure is logged and the rest still run. */
  async flushAll(): Promise<void> {
    for (const [name, provider] of [...this.providers]) {
      try {
        await provider.flush();
      } catch (e) {
        logger.warning("Error flushing provider %s: %s", name, e);
      }
    }
  }
}

let globalRegistry: ProviderRegistry | null = null;

/** The global provider registry. */
export function getProviderRegistry(): ProviderRegistry {
  globalRegistry ??= new ProviderRegistry();
  return globalRegistry;
}

/** Register a provider in the global registry. */
export function registerProvider(
  name: string,
  provider: ObservabilityProvider,
  overwrite = false,
): void {
  getProviderRegistry().register(name, provider, overwrite);
}

/** A provider from the global registry, or null. */
export function getProvider(name: string): ObservabilityProvider | null {
  return getProviderRegistry().get(name);
}
