// Port of continuum/memory/providers/__init__.py: the memory provider registry.
// Python imports Mem0Provider here when mem0ai is installed. In TS, @shyftlabs/continuum-memory-mem0 (05-WP4)
// registers itself on import, so "mem0" is in the registry exactly when that package is loaded.
import { BaseMemoryProvider } from "../base.js";
import type { MemoryConfig } from "../config.js";

export { BaseMemoryProvider };

/** The config handed to a provider's constructor. */
export type MemoryProviderConfig = MemoryConfig;

/** A provider class: constructed with the memory config. */
export type MemoryProviderClass = new (config: MemoryProviderConfig) => BaseMemoryProvider;

/** Provider name → class, in registration order. */
export const PROVIDER_REGISTRY: Map<string, MemoryProviderClass> = new Map();

/** Register (or replace) a memory provider. */
export function registerProvider(name: string, providerClass: MemoryProviderClass): void {
  PROVIDER_REGISTRY.set(name, providerClass);
}

/** Get a provider class by name; throws (Python ValueError) when it is not registered. */
export function getProviderClass(name: string): MemoryProviderClass {
  const cls = PROVIDER_REGISTRY.get(name);
  if (!cls) {
    const available =
      PROVIDER_REGISTRY.size > 0 ? [...PROVIDER_REGISTRY.keys()].join(", ") : "none";
    throw new Error(`Unknown memory provider: ${name}. Available providers: ${available}`);
  }
  return cls;
}

/** Create a provider instance. */
export function createProvider(name: string, config: MemoryProviderConfig): BaseMemoryProvider {
  return new (getProviderClass(name))(config);
}

/** Registered provider names. */
export function listProviders(): string[] {
  return [...PROVIDER_REGISTRY.keys()];
}

/** Whether the mem0 provider is available (registered by @shyftlabs/continuum-memory-mem0). */
export function isMem0Available(): boolean {
  return PROVIDER_REGISTRY.has("mem0");
}
