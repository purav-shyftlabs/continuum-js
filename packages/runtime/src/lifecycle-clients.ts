// The client steps of OrchestratorLifecycle (continuum/core/lifecycle.py `_initialize_clients`,
// `_log_service_configurations`, `_shutdown_clients`), kept apart to hold lifecycle.ts under 500 lines.
import { getLogger, type OrchestratorLogger, settings } from "@shyftlabs/continuum-core";
import {
  getGlobalMemoryClient,
  initializeGlobalMemory,
  resetGlobalMemory,
} from "@shyftlabs/continuum-memory";
import {
  ensureLangfuseLoaded,
  getProviderManager,
  initializeObservability,
  ObservabilityConfig,
} from "@shyftlabs/continuum-observability";
import {
  getGlobalSessionClient,
  initializeGlobalSessionClient,
} from "@shyftlabs/continuum-session";
import { getContainer } from "./container.js";
import { importSibling } from "./import-sibling.js";

const logger: OrchestratorLogger = getLogger("continuum.core.lifecycle");

// @shyftlabs/continuum-temporal is an optional peer, loaded lazily as Python's `from continuum.temporal import`.
const TEMPORAL = "@shyftlabs/continuum-temporal";

/** The slice of `@shyftlabs/continuum-temporal` the lifecycle uses. */
export interface TemporalModuleLike {
  getTemporalClient(): {
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    readonly isConnected: boolean;
  };
  getWorkerManager(): { readonly isRunning: boolean; stop(): Promise<void> };
}

/** Test seams (the Python tests monkeypatch the lazy imports). */
export const lifecycleInternals: { importTemporal: () => Promise<TemporalModuleLike> } = {
  importTemporal: () => importSibling<TemporalModuleLike>(TEMPORAL),
};

/** The temporal module, or null when it cannot be loaded (Python's ImportError branches). */
async function importTemporal(): Promise<TemporalModuleLike | null> {
  try {
    return await lifecycleInternals.importTemporal();
  } catch {
    return null;
  }
}

/** Initialize all global clients; each step logs and swallows its own failure. */
export async function initializeClients(components: string[]): Promise<void> {
  try {
    const config = new ObservabilityConfig();
    if (config.isConfigured()) {
      // Spec 06 §4.2: the async-capable lifecycle waits for the optional langfuse import first.
      await ensureLangfuseLoaded();
      const manager = initializeObservability(config);
      if (manager.isEnabled) {
        components.push("observability");
        logger.debug("Observability providers initialized");
      }
    }
  } catch (e) {
    logger.warning("Failed to initialize observability: %s", e);
  }

  if (settings.memoryEnabled) {
    try {
      if (initializeGlobalMemory()) {
        components.push("memory");
        logger.debug("Memory client initialized");
      }
    } catch (e) {
      logger.warning("Failed to initialize Memory client: %s", e);
    }
  }

  if (settings.sessionEnabled) {
    try {
      if (initializeGlobalSessionClient()) {
        components.push("session");
        logger.debug("Session client initialized");
      }
    } catch (e) {
      logger.warning("Failed to initialize Session client: %s", e);
    }
  }

  if (settings.temporalEnabled) {
    const temporal = await importTemporal();
    if (temporal === null) {
      logger.debug("temporalio not installed, skipping Temporal init");
    } else {
      try {
        await temporal.getTemporalClient().connect();
        components.push("temporal");
        logger.debug("Temporal client connected");
      } catch (e) {
        // A missing @temporalio/* peer surfaces here, not at import: Python's ImportError branch.
        if ((e as { code?: unknown })?.code === "ERR_MODULE_NOT_FOUND")
          logger.debug("temporalio not installed, skipping Temporal init");
        else logger.warning("Failed to connect to Temporal: %s", e);
      }
    }
  }
}

/** Log service configurations and modes (verbatim Python lines). */
export function logServiceConfigurations(): void {
  logger.info("📊 Service Configurations:");

  if (settings.memoryEnabled) {
    try {
      const client = getGlobalMemoryClient();
      if (client?.isEnabled) {
        const c = client.config;
        const suffix = c.embedder_api_base ? ` base_url=${c.embedder_api_base}` : " (direct)";
        logger.info(
          "  💾 Memory: enabled | isolation=%s | embedder=%s/%s%s",
          c.memory_isolation,
          c.embedder_provider,
          c.embedder_model,
          suffix,
        );
      } else {
        logger.info("  💾 Memory: disabled or not initialized");
      }
    } catch (e) {
      logger.debug("Could not get memory configuration: %s", e);
      logger.info("  💾 Memory: enabled (configuration unavailable)");
    }
  } else {
    logger.info("  💾 Memory: disabled");
  }

  if (settings.sessionEnabled) {
    try {
      const client = getGlobalSessionClient();
      if (client?.isEnabled)
        logger.info("  💬 Session: enabled | redis=%s", client.config.redis_host);
      else logger.info("  💬 Session: disabled or not initialized");
    } catch (e) {
      logger.debug("Could not get session configuration: %s", e);
      logger.info("  💬 Session: enabled (configuration unavailable)");
    }
  } else {
    logger.info("  💬 Session: disabled");
  }

  try {
    const manager = getProviderManager();
    if (manager?.isEnabled) {
      const registry = (manager as unknown as { _registry: { getEnabled(): object } })._registry;
      logger.info("  📈 Observability: enabled | providers=%s", Object.keys(registry.getEnabled()));
    } else {
      logger.info("  📈 Observability: disabled or not configured");
    }
  } catch (e) {
    logger.debug("Could not get observability configuration: %s", e);
    logger.info("  📈 Observability: configuration unavailable");
  }

  try {
    if (getContainer().llmClient) {
      logger.info("  🤖 LLM: enabled | default_model=%s", settings.defaultLlmModel || "not set");
    } else {
      logger.info("  🤖 LLM: not available");
    }
  } catch (e) {
    logger.debug("Could not get LLM configuration: %s", e);
    logger.info("  🤖 LLM: configuration unavailable");
  }
}

/**
 * Shut down every initialized client: observability (unless shared), temporal worker and client,
 * the container, then the global memory client the lifecycle created.
 */
export async function shutdownClients(components: string[]): Promise<void> {
  if (components.includes("observability")) {
    if (!settings.sharedServicesEnabled) {
      try {
        const manager = getProviderManager();
        await manager.flush();
        await manager.shutdown();
        logger.debug("Langfuse client shutdown");
      } catch (e) {
        logger.warning("Error shutting down Langfuse: %s", e);
      }
    } else {
      logger.debug("Langfuse is a shared service, skipping all operations (no flush, no shutdown)");
    }
  }

  if (components.includes("temporal")) {
    const temporal = await importTemporal();
    if (temporal !== null) {
      try {
        const manager = temporal.getWorkerManager();
        if (manager.isRunning) {
          await manager.stop();
          logger.debug("Temporal worker stopped");
        }
      } catch (e) {
        logger.warning("Error stopping Temporal worker: %s", e);
      }
      try {
        const client = temporal.getTemporalClient();
        if (client.isConnected) {
          await client.disconnect();
          logger.debug("Temporal client disconnected");
        }
      } catch (e) {
        logger.warning("Error disconnecting Temporal client: %s", e);
      }
    }
  }

  try {
    await getContainer().shutdown();
  } catch (e) {
    logger.warning("Error during container shutdown: %s", e);
  }

  // The global memory client from initializeGlobalMemory() is independent of the container's
  // lazily created one; close it so the provider's resources are not leaked.
  if (components.includes("memory")) {
    try {
      const globalMem = getGlobalMemoryClient();
      if (globalMem?.isEnabled) await globalMem.close();
      resetGlobalMemory();
    } catch (e) {
      logger.debug("Non-critical: global memory client cleanup: %s", e);
    }
  }
}
