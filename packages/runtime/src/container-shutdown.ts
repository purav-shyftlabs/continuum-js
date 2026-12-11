// Container.shutdown() (spec 06 §3.10): the ordered async shutdown, kept apart for file size.

import { getLogger, type OrchestratorLogger, settings } from "@shyftlabs/continuum-core";
import type { LLMClient } from "@shyftlabs/continuum-llm";
import type { BaseSessionProvider } from "@shyftlabs/continuum-session";
import type { Container } from "./container.js";
import { TimeoutError, withTimeout } from "./timeout.js";

const logger: OrchestratorLogger = getLogger("continuum.core.container");

/** The Langfuse client surface the container flushes and shuts down. */
interface FlushableClient {
  flush(): unknown;
  shutdown(): unknown;
}

/** Body of `Container.shutdown()`. */
export async function shutdownContainer(c: Container): Promise<void> {
  logger.info("Shutting down container clients...");
  const shared = settings.sharedServicesEnabled;

  if (c._langfuseInitialized && c._langfuseClient !== null) {
    if (!shared) {
      try {
        const client = c._langfuseClient as FlushableClient;
        await client.flush();
        await client.shutdown();
        logger.debug("Langfuse client shutdown complete");
      } catch (e) {
        logger.warning("Error shutting down Langfuse client: %s", e);
      }
    } else {
      logger.debug("Langfuse is a shared service, skipping all operations (no flush, no shutdown)");
    }
  }

  if (c._tracingInitialized && c._tracingManager !== null) {
    if (!shared) {
      try {
        await c._tracingManager.shutdown();
        logger.debug("Tracing manager shutdown complete");
      } catch (e) {
        logger.warning("Error shutting down tracing manager: %s", e);
      }
    } else {
      logger.debug("Tracing manager is part of shared service, skipping shutdown");
    }
  }

  // Drain background writes BEFORE closing the memory client so in-flight work is not lost.
  if (c._backgroundTasks.size > 0) {
    try {
      await c._backgroundTasks.drain(10.0);
      logger.debug("Background tasks drained");
    } catch (e) {
      logger.warning("Error draining background tasks: %s", e);
    }
  }

  if (c._memoryInitialized && c._memoryClient !== null) {
    try {
      await withTimeout(c._memoryClient.close(), 5000);
      logger.debug("Memory client closed");
    } catch (e) {
      if (e instanceof TimeoutError) {
        logger.warning("Memory client close timed out after 5s — force-releasing reference");
        c._memoryClient = null;
      } else {
        logger.warning("Error closing memory client: %s", e);
      }
    }
  }

  // May lazily initialize the session client, as in Python.
  const provider = c.sessionProvider as
    | (BaseSessionProvider & { close?: () => Promise<void> })
    | null;
  if (c._sessionInitialized && provider !== null) {
    if (shared) {
      logger.debug("Redis is a shared service, skipping connection close");
    } else {
      try {
        if (typeof provider.close === "function") {
          await withTimeout(provider.close(), 5000);
          logger.debug("Session provider closed");
        } else {
          logger.debug("Session provider doesn't have close() method");
        }
      } catch (e) {
        if (e instanceof TimeoutError) {
          logger.warning("Session provider close timed out after 5s — force-releasing reference");
        } else {
          logger.warning("Error closing session manager: %s", e);
        }
      }
    }
  }

  if (c._llmInitialized && c._llmClient !== null) {
    const llm = c._llmClient as LLMClient & { cleanup?: () => Promise<void> };
    try {
      if (typeof llm.cleanup === "function") {
        await withTimeout(llm.cleanup(), 5000);
        logger.debug("LLM client cleanup complete");
      }
    } catch (e) {
      if (e instanceof TimeoutError) {
        logger.warning("LLM client cleanup timed out after 5s — force-releasing reference");
        c._llmClient = null;
      } else {
        logger.warning("Error during LLM client cleanup: %s", e);
      }
    }
  }

  c.reset();
  logger.info("Container shutdown complete");
}
