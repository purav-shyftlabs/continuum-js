// Port of continuum/session/providers/__init__.py: the session provider registry.
//
// "memory" is always registered. The Redis providers live in @shyftlabs/continuum-session-redis, which
// registers "redis" (and "upstash" from its `/upstash` entry) when it is imported, the way Python
// registers RedisSessionProvider only when the redis package imports.
import type { BaseSessionProvider } from "../base.js";
import type { SessionConfig } from "../config.js";
import { MemorySessionProvider } from "./memory.js";

/** A session provider class: constructed with the session config. */
export type SessionProviderClass = new (config: SessionConfig) => BaseSessionProvider;

/** Provider registry: provider name -> class. */
export const PROVIDER_REGISTRY: Map<string, SessionProviderClass> = new Map();

/** Register a session provider under `name` (e.g. "redis", "dynamodb"). */
export function registerProvider(name: string, providerClass: SessionProviderClass): void {
  PROVIDER_REGISTRY.set(name, providerClass);
}

/**
 * The provider class registered under `name`.
 * @throws ValueError when no provider has that name.
 */
export function getProviderClass(name: string): SessionProviderClass {
  const cls = PROVIDER_REGISTRY.get(name);
  if (cls === undefined) {
    const available = PROVIDER_REGISTRY.size ? [...PROVIDER_REGISTRY.keys()].join(", ") : "none";
    throw Object.assign(
      new Error(`Unknown session provider: ${name}. Available providers: ${available}`),
      { name: "ValueError" },
    );
  }
  return cls;
}

/** Create a provider instance by name. */
export function createProvider(name: string, config: SessionConfig): BaseSessionProvider {
  return new (getProviderClass(name))(config);
}

/** Registered provider names. */
export function listProviders(): string[] {
  return [...PROVIDER_REGISTRY.keys()];
}

/** Whether the Redis provider is available (`@shyftlabs/continuum-session-redis` has been imported). */
export function isRedisAvailable(): boolean {
  return PROVIDER_REGISTRY.has("redis");
}

registerProvider("memory", MemorySessionProvider);

export { type MemorySessionEntry, MemorySessionProvider } from "./memory.js";
