// Port of continuum/connectors/registry.py: the single discovery point for all connectors.
// Concrete connectors register here so callers can look them up by name, list them, and run a
// uniform health check across every enabled service.
import { type BaseConnector, ConnectionMode } from "./base.js";
import { LangfuseConnector } from "./langfuse.js";
import { RedisConnector } from "./redis.js";
import { TemporalConnector } from "./temporal.js";
import { VectorStoreConnector } from "./vector-store.js";

// Insertion order = Python dict order (health_check_all probes in it).
const REGISTRY = new Map<string, BaseConnector<unknown>>();

const pyError = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

/**
 * Register a connector under `name`.
 * @throws ValueError if the name is already taken unless `replace` is true.
 */
export function registerConnector(
  name: string,
  connector: BaseConnector<unknown>,
  { replace = false }: { replace?: boolean } = {},
): void {
  if (REGISTRY.has(name) && !replace) {
    throw pyError(
      "ValueError",
      `Connector '${name}' is already registered. Pass replace=True to override.`,
    );
  }
  REGISTRY.set(name, connector);
}

/**
 * The connector registered under `name`.
 * @throws KeyError with the available names if not found.
 */
export function getConnector(name: string): BaseConnector<unknown> {
  const connector = REGISTRY.get(name);
  if (connector === undefined) {
    const available = listConnectors().join(", ") || "none";
    throw pyError("KeyError", `Unknown connector: '${name}'. Available: ${available}`);
  }
  return connector;
}

/** Registered connector names (sorted). */
export function listConnectors(): string[] {
  return [...REGISTRY.keys()].sort();
}

/** A snapshot mapping of all registered connectors. */
export function allConnectors(): Record<string, BaseConnector<unknown>> {
  return Object.fromEntries(REGISTRY);
}

/**
 * Register the built-in connectors (redis, vector_store, temporal, langfuse). Idempotent by default
 * (`replace: true`). Each is constructed from the global settings; consumers can re-register a
 * custom-config instance.
 */
export function registerDefaultConnectors({ replace = true }: { replace?: boolean } = {}): void {
  registerConnector("redis", new RedisConnector(), { replace });
  registerConnector("vector_store", new VectorStoreConnector(), { replace });
  registerConnector("temporal", new TemporalConnector(), { replace });
  registerConnector("langfuse", new LangfuseConnector(), { replace });
}

/** Remove a connector from the registry (no error if absent). For tests. */
export function unregisterConnector(name: string): void {
  REGISTRY.delete(name);
}

/**
 * Probe every registered connector (sequentially, in registration order) and return a
 * per-connector report. Disabled connectors are reported as `disabled` and never probed.
 */
export async function healthCheckAll(): Promise<Record<string, Record<string, unknown>>> {
  const report: Record<string, Record<string, unknown>> = {};
  for (const [name, connector] of REGISTRY) {
    if (!connector.isEnabled) {
      report[name] = { status: "disabled", mode: ConnectionMode.DISABLED };
      continue;
    }
    const ok = await connector.aping();
    report[name] = { status: ok ? "healthy" : "unhealthy", ...connector.describe() };
  }
  return report;
}
