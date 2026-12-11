// Port of continuum/core/lifecycle.py: eager initialization and graceful shutdown of the SDK
// (observability, memory, session, temporal, container). Framework-agnostic.
import {
  getLogger,
  logOpts,
  type OrchestratorLogger,
  pyFloatRepr,
  pyRepr,
  pyStr,
} from "@shyftlabs/continuum-core";
import { getHealthChecker, type HealthCheck } from "./health.js";
import { HealthStatus, type OverallHealthResult } from "./health-types.js";
import {
  initializeClients,
  logServiceConfigurations,
  shutdownClients,
} from "./lifecycle-clients.js";
import { InitializationResult, LifecycleState, validateConfiguration } from "./lifecycle-config.js";
import { withTimeout } from "./timeout.js";

const logger: OrchestratorLogger = getLogger("continuum.core.lifecycle");

/** An async shutdown callback. */
export type ShutdownCallback = () => Promise<void>;

/** Options of `OrchestratorLifecycle` (Python keyword arguments). */
export interface OrchestratorLifecycleOptions {
  /** Timeout in seconds for graceful shutdown (default 10.0). */
  shutdownTimeout?: number;
  /** If true, initialization fails if any dependency is unhealthy. */
  failOnUnhealthy?: boolean;
  /** If true, verify all connections at startup (eager mode). Default true. */
  verifyConnections?: boolean;
  /** If false, don't register signal handlers (e.g. a framework handles signals). Default true. */
  enableSignalHandlers?: boolean;
}

type Signal = "SIGTERM" | "SIGINT";
interface DenoLike {
  addSignalListener?(sig: Signal, fn: () => void): void;
  removeSignalListener?(sig: Signal, fn: () => void): void;
}

/**
 * Manages SDK lifecycle with eager initialization and graceful shutdown: connection verification at
 * startup, shutdown with timeout, `await using` support and signal handling.
 *
 * @example
 * const lifecycle = new OrchestratorLifecycle();
 * const result = await lifecycle.initialize();
 * if (!result.success) console.log("Initialization failed:", result.errors);
 * await lifecycle.shutdown();
 *
 * // or: await using lifecycle = await new OrchestratorLifecycle().enter();
 */
export class OrchestratorLifecycle {
  _shutdownTimeout: number;
  _failOnUnhealthy: boolean;
  _verifyConnections: boolean;
  _enableSignalHandlers: boolean;
  _state: LifecycleState = LifecycleState.NOT_INITIALIZED;
  _healthChecker: HealthCheck;
  // Python's `_shutdown_event` (asyncio.Event) is never used, so it is dropped (spec 06 §4.12).
  _shutdownCallbacks: ShutdownCallback[] = [];
  /** Initialized components, tracked for cleanup. */
  _initializedComponents: string[] = [];
  /** Whether SIGTERM/SIGINT listeners are registered (Python's add_signal_handler replaces, not adds). */
  _signalHandlersRegistered = false;
  /** The registered listeners, removed again at the end of shutdown. */
  _signalListeners: [Signal, () => void][] = [];

  constructor(options: OrchestratorLifecycleOptions = {}) {
    this._shutdownTimeout = options.shutdownTimeout ?? 10.0;
    this._failOnUnhealthy = options.failOnUnhealthy ?? false;
    this._verifyConnections = options.verifyConnections ?? true;
    this._enableSignalHandlers = options.enableSignalHandlers ?? true;
    this._healthChecker = getHealthChecker();
  }

  /** Current lifecycle state. */
  get state(): LifecycleState {
    return this._state;
  }

  /** Whether the SDK is running. */
  get isRunning(): boolean {
    return this._state === LifecycleState.RUNNING;
  }

  /** Register an async callback to be called during shutdown. */
  registerShutdownCallback(callback: ShutdownCallback): void {
    this._shutdownCallbacks.push(callback);
  }

  /**
   * Initialize the SDK with eager connection verification: validate configuration, health check
   * all dependencies, initialize global clients (memory, session, observability, temporal).
   */
  async initialize(): Promise<InitializationResult> {
    // The state changes synchronously before the first await (Python holds a lock here).
    if (this._state === LifecycleState.RUNNING) {
      logger.warning("SDK already initialized");
      return new InitializationResult({
        success: true,
        state: this._state,
        warnings: ["SDK already initialized"],
      });
    }
    if (this._state === LifecycleState.INITIALIZING) {
      logger.warning("SDK initialization already in progress");
      return new InitializationResult({
        success: false,
        state: this._state,
        errors: ["Initialization already in progress"],
      });
    }
    this._state = LifecycleState.INITIALIZING;

    const errors: string[] = [];
    const warnings: string[] = [];
    let health: OverallHealthResult | null = null;
    const failed = (): InitializationResult => {
      this._state = LifecycleState.FAILED;
      return new InitializationResult({
        success: false,
        state: this._state,
        health,
        errors,
        warnings,
      });
    };

    logger.info("Initializing Orchestrator SDK...");
    // Python re-raises KeyboardInterrupt and SystemExit here instead of reporting them as an init
    // failure; JS has no such exceptions (Ctrl+C is a signal), so every error is a failure.
    try {
      logger.info("Validating configuration...");
      const [configErrors, configWarnings] = validateConfiguration();
      for (const err of configErrors) {
        errors.push(String(err));
        logger.error("❌ Config: %s", String(err));
      }
      for (const warn of configWarnings) {
        warnings.push(String(warn));
        logger.warning("⚠️ Config: %s", String(warn));
      }
      if (configErrors.length > 0 && this._failOnUnhealthy) {
        logger.error("Configuration validation failed: %s error(s)", configErrors.length);
        return failed();
      }
      if (configErrors.length === 0) logger.info("✓ Configuration validated");

      if (this._verifyConnections) {
        logger.info("Verifying dependency connections...");
        health = await this._healthChecker.checkAll(10.0);
        for (const check of health.checks) {
          const msg = `${check.name}: ${check.message}`;
          if (check.status === HealthStatus.UNHEALTHY) {
            (this._failOnUnhealthy ? errors : warnings).push(msg);
          } else if (check.status === HealthStatus.DEGRADED) {
            warnings.push(msg);
          } else {
            logger.info("✓ %s: %s", check.name, check.message);
          }
        }
        if (errors.length > 0 && this._failOnUnhealthy) {
          logger.error("Initialization failed: %s", errors);
          return failed();
        }
      }

      await this._initializeClients();
      this._logServiceConfigurations();
      if (this._enableSignalHandlers) this._setupSignalHandlers();
      else logger.debug("Signal handlers disabled (likely using FastAPI lifespan)");

      this._state = LifecycleState.RUNNING;
      logger.info("Orchestrator SDK initialized successfully");
      return new InitializationResult({
        success: true,
        state: this._state,
        health,
        errors,
        warnings,
      });
    } catch (e) {
      errors.push(`Initialization error: ${pyStr(e)}`);
      logger.error("SDK initialization failed: %s", e, logOpts({ excInfo: e }));
      return failed();
    }
  }

  /** Initialize all global clients; each step logs and swallows its own failure. */
  async _initializeClients(): Promise<void> {
    await initializeClients(this._initializedComponents);
  }

  /** Log service configurations and modes (verbatim Python lines). */
  _logServiceConfigurations(): void {
    logServiceConfigurations();
  }

  /**
   * Register SIGTERM/SIGINT handlers for graceful shutdown (Deno: `Deno.addSignalListener`, else
   * `process.on`). Registering one disables the runtime's default exit, as Python's
   * `add_signal_handler` does; the process is never exited here. If registration fails, fall back to
   * a `beforeExit` hook (Python's atexit).
   */
  _setupSignalHandlers(): void {
    if (this._signalHandlersRegistered) return;
    const g = globalThis as { Deno?: DenoLike; process?: NodeJS.Process };
    const on = (sig: Signal): (() => void) => {
      const fn = (): void => void this._signalHandler(sig);
      this._signalListeners.push([sig, fn]);
      return fn;
    };
    try {
      if (typeof g.Deno?.addSignalListener === "function") {
        for (const sig of SIGNALS) g.Deno.addSignalListener(sig, on(sig));
      } else if (typeof g.process?.on === "function") {
        for (const sig of SIGNALS) g.process.on(sig, on(sig));
      } else {
        logger.debug("Signal handlers not supported in this runtime");
        return;
      }
      this._signalHandlersRegistered = true;
      logger.debug("Signal handlers registered");
    } catch {
      if (typeof g.process?.once !== "function") {
        logger.debug("Signal handlers not supported in this runtime");
        return;
      }
      g.process.once("beforeExit", () => void this._syncShutdown());
      logger.debug("Atexit handler registered");
    }
  }

  /**
   * Remove the listeners `_setupSignalHandlers` added, so later signals get the runtime's default
   * exit again (Python's handlers go away when asyncio.run closes the loop). Without this a process
   * whose shared Redis socket stays open after shutdown ignores Ctrl+C and SIGTERM.
   */
  _removeSignalHandlers(): void {
    const g = globalThis as { Deno?: DenoLike; process?: NodeJS.Process };
    for (const [sig, fn] of this._signalListeners.splice(0)) {
      try {
        if (typeof g.Deno?.removeSignalListener === "function")
          g.Deno.removeSignalListener(sig, fn);
        else g.process?.off?.(sig, fn);
      } catch {
        // Nothing to undo: the listener was never added.
      }
    }
    this._signalHandlersRegistered = false;
  }

  /** Handle a shutdown signal. */
  async _signalHandler(sig: Signal): Promise<void> {
    if (this._state === LifecycleState.SHUTTING_DOWN || this._state === LifecycleState.SHUTDOWN) {
      logger.debug("Ignoring %s signal - shutdown already in progress", sig);
      return;
    }
    logger.info("Received signal %s, initiating shutdown...", sig);
    await this.shutdown();
  }

  /** Shutdown for the exit hook (Python atexit). */
  async _syncShutdown(): Promise<void> {
    if (this._state !== LifecycleState.RUNNING) return;
    try {
      await this.shutdown();
    } catch (e) {
      logger.warning("Error during sync shutdown: %s", e);
    }
  }

  /**
   * Gracefully shut down the SDK: run the registered callbacks with a timeout, flush and close all
   * clients, then set SHUTDOWN.
   */
  async shutdown(): Promise<void> {
    if (this._state === LifecycleState.SHUTTING_DOWN || this._state === LifecycleState.SHUTDOWN) {
      logger.debug("Shutdown already in progress or completed");
      return;
    }
    if (this._state !== LifecycleState.RUNNING) {
      logger.debug("Cannot shutdown from state: %s", this._state);
      return;
    }
    this._state = LifecycleState.SHUTTING_DOWN;

    logger.info("Initiating graceful shutdown...");
    try {
      if (this._shutdownCallbacks.length > 0) {
        logger.debug("Running %s shutdown callbacks...", this._shutdownCallbacks.length);
        // Started together like asyncio.gather(return_exceptions=True); a sync throw is a rejection.
        const tasks = this._shutdownCallbacks.map(async (cb) => cb());
        try {
          await withTimeout(Promise.allSettled(tasks), this._shutdownTimeout * 1000);
        } catch {
          logger.warning(
            "Shutdown callbacks timed out after %ss",
            pyFloatRepr(this._shutdownTimeout),
          );
        }
      }
      await this._shutdownClients();
      this._state = LifecycleState.SHUTDOWN;
      logger.info("Orchestrator SDK shutdown complete");
    } catch (e) {
      logger.error("Error during shutdown: %s", e);
      this._state = LifecycleState.SHUTDOWN;
    } finally {
      this._removeSignalHandlers();
    }
  }

  /**
   * Shut down every initialized client: observability (unless shared), temporal worker and client,
   * the container, then the global memory client the lifecycle created.
   */
  async _shutdownClients(): Promise<void> {
    await shutdownClients(this._initializedComponents);
  }

  /** Current health status of all dependencies. */
  getHealth(): Promise<OverallHealthResult> {
    return this._healthChecker.checkAll();
  }

  /**
   * `__aenter__`: initialize, throwing when it failed and `failOnUnhealthy` is set. Use as
   * `await using lifecycle = await new OrchestratorLifecycle().enter();`.
   */
  async enter(): Promise<this> {
    const result = await this.initialize();
    if (!result.success && this._failOnUnhealthy) {
      throw new Error(`SDK initialization failed: ${pyRepr(result.errors)}`);
    }
    return this;
  }

  /** `__aexit__`: shut down. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.shutdown();
  }
}

const SIGNALS: readonly Signal[] = ["SIGTERM", "SIGINT"];

let globalLifecycle: OrchestratorLifecycle | null = null;

/** The global lifecycle manager; the options apply only on the first call. */
export function getLifecycleManager(
  options: OrchestratorLifecycleOptions = {},
): OrchestratorLifecycle {
  globalLifecycle ??= new OrchestratorLifecycle(options);
  return globalLifecycle;
}

/** Initialize the SDK through the global lifecycle manager. */
export function initializeOrchestrator(
  options: { failOnUnhealthy?: boolean; verifyConnections?: boolean } = {},
): Promise<InitializationResult> {
  const { failOnUnhealthy = false, verifyConnections = true } = options;
  return getLifecycleManager({ failOnUnhealthy, verifyConnections }).initialize();
}

/** Shut down the SDK; a no-op if no global lifecycle manager exists. */
export async function shutdownOrchestrator(): Promise<void> {
  if (globalLifecycle !== null) await globalLifecycle.shutdown();
}

/** Drop the global lifecycle manager (for testing; no Python counterpart). */
export function _resetLifecycleManager(): void {
  globalLifecycle = null;
}
