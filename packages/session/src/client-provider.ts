// SessionClient provider selection (continuum/session/client.py): the lazy Redis-or-fallback
// resolution, the degradation gauge, and the legacy synchronous registry path.
import { InsecureConfigurationError, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import type { BaseSessionProvider } from "./base.js";
import { internals, logger } from "./client-support.js";
import type { SessionConfig } from "./config.js";
import { SessionConnectionError } from "./exceptions.js";
import { createProvider, listProviders, MemorySessionProvider } from "./providers/index.js";

/** The SessionClient members provider resolution needs. */
export interface ProviderHost {
  readonly config: SessionConfig;
  /** Build the in-memory provider, warn once and mark persistence degraded. */
  _makeMemoryFallback(reason: string): BaseSessionProvider;
}

/** Gauge `session_persistence_degraded`: 1.0 serving in-memory, 0.0 healthy Redis. Best-effort. */
export function emitDegradedMetric(degraded: boolean): void {
  try {
    internals
      .getMetricsCollector()
      .recordMetric("session_persistence_degraded", degraded ? 1.0 : 0.0);
  } catch {
    // metrics are best-effort
  }
}

/** The configured fallback policy: 'degrade' -> in-memory fallback; 'fail' -> SessionConnectionError. */
function fallbackOrFail(host: ProviderHost, reason: string): BaseSessionProvider {
  if (host.config.fallback_mode === "fail") {
    throw new SessionConnectionError(
      `Session persistence unavailable and SESSION_FALLBACK_MODE=fail: ${reason}`,
    );
  }
  return host._makeMemoryFallback(reason);
}

/** Pick the concrete provider from configuration and reachability (probed once). */
export async function resolveProvider(host: ProviderHost): Promise<BaseSessionProvider> {
  const cfg = host.config;
  // Explicitly requested in-memory provider: chosen, not a degradation.
  if (cfg.provider === "memory") {
    logger.info("Session provider initialized: memory (in-process)");
    return new MemorySessionProvider(cfg);
  }
  if (!cfg.is_configured()) return fallbackOrFail(host, "Redis is not configured");

  let redisProvider: BaseSessionProvider;
  try {
    redisProvider = createProvider(cfg.provider, cfg);
  } catch (e) {
    // Fail closed: an insecure secret is an operator error, not an outage.
    if (e instanceof InsecureConfigurationError) throw e;
    return fallbackOrFail(host, `Redis provider unavailable (${pyStr(e)})`);
  }

  const probe = redisProvider as { aping?: () => Promise<boolean>; lastProbeError?: string | null };
  const reachable = typeof probe.aping === "function" ? await probe.aping() : true;
  if (reachable) {
    logger.info("Session provider initialized: %s", redisProvider.providerName ?? cfg.provider);
    emitDegradedMetric(false);
    return redisProvider;
  }
  // Prefer the concrete cause the probe recorded (auth, TLS, config) over the generic wording.
  const reason = probe.lastProbeError;
  return fallbackOrFail(host, reason ? `Redis probe failed: ${reason}` : "Redis is unreachable");
}

/** Legacy synchronous resolution from the registry (`list_providers()[0]` when the name is missing). */
export function initializeProvider(config: SessionConfig): BaseSessionProvider | null {
  if (!config.enabled) {
    logger.info("Sessions are disabled. Set SESSION_ENABLED=true to enable.");
    return null;
  }
  try {
    let providerName = config.provider;
    const available = listProviders();
    if (!available.length) {
      logger.error(
        "No session providers available. Install a provider package " +
          "(e.g., pip install redis for Redis provider)",
      );
      return null;
    }
    if (!available.includes(providerName)) {
      logger.warning(
        "Provider '%s' not available. Available providers: %s. Falling back to '%s'",
        providerName,
        pyRepr(available),
        available[0],
      );
      providerName = available[0] as string;
    }
    const provider = createProvider(providerName, config);
    logger.info("Session provider initialized: %s", providerName);
    return provider;
  } catch (e) {
    // Fail closed on an insecure secret instead of a confusing "not available" later.
    if (e instanceof InsecureConfigurationError) throw e;
    logger.error("Failed to initialize session provider: %s", pyStr(e));
    return null;
  }
}
