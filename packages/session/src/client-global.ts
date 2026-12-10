// The global SessionClient (continuum/session/client.py module functions). No lock: JS runs this
// synchronously on one thread.
import { SessionClient } from "./client.js";
import type { MemoryClientLike } from "./client-support.js";
import type { SessionConfig } from "./config.js";

let globalClient: SessionClient | null = null;
let globalInitialized = false;

/**
 * Initialize the global SessionClient once at startup; later calls return the existing status.
 * @returns whether the global client exists and sessions are enabled.
 */
export function initializeGlobalSessionClient(
  sessionConfig: SessionConfig | null = null,
  memoryClient: MemoryClientLike | null = null,
): boolean {
  if (globalInitialized) return globalClient?.isEnabled ?? false;
  globalClient = new SessionClient({ sessionConfig, memoryClient, autoInitialize: true });
  globalInitialized = true;
  return globalClient.isEnabled;
}

/** The global SessionClient, initialized on first use. */
export function getGlobalSessionClient(): SessionClient {
  if (!globalInitialized) initializeGlobalSessionClient();
  if (globalClient === null) {
    globalClient = new SessionClient({ autoInitialize: true });
    globalInitialized = true;
  }
  return globalClient;
}

/** Reset the global session client (tests). */
export function resetGlobalSession(): void {
  globalClient = null;
  globalInitialized = false;
}
