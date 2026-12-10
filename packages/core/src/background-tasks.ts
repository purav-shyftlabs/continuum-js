// Port of continuum/core/background_tasks.py: fire-and-forget tasks with ownership and draining.
// Every spawned promise gets a rejection handler (the Python `_on_done`), so a failure is logged
// instead of crashing Node with an unhandled rejection. JS has no "no running loop" case and
// promises cannot be cancelled; drain never cancelled in Python either (spec 06 section 4.6).
import { getLogger, logOpts } from "./logging/index.js";
import type { OrchestratorLogger } from "./logging/logger.js";

/** The registry module's logger (tests spy on it). */
export const logger: OrchestratorLogger = getLogger("continuum.core.background_tasks");

/** A spawned task: its label (Python task name) and the work's promise. */
export interface BackgroundTask {
  readonly label: string;
  readonly promise: Promise<unknown>;
}

/** Options for `new BackgroundTaskRegistry(name, options)`. */
export interface BackgroundTaskRegistryOptions {
  /** Edge runtimes (Cloudflare, Vercel): forwards each spawned task to `ctx.waitUntil`. */
  waitUntil?: (p: Promise<unknown>) => void;
}

let taskCounter = 0;

/**
 * Owns fire-and-forget tasks and drains them on shutdown.
 *
 * Example:
 * ```ts
 * const registry = new BackgroundTaskRegistry();
 * registry.spawn(() => someWork());   // returns immediately
 * await registry.drain(5.0);          // at shutdown
 * ```
 */
export class BackgroundTaskRegistry {
  readonly #name: string;
  readonly #waitUntil: ((p: Promise<unknown>) => void) | undefined;
  /** In-flight tasks, each mapped to a promise that settles (never rejects) after cleanup. */
  readonly #tasks = new Map<BackgroundTask, Promise<void>>();

  constructor(name = "background", options: BackgroundTaskRegistryOptions = {}) {
    this.#name = name;
    this.#waitUntil = options.waitUntil;
  }

  /**
   * Schedule work as an owned background task. A factory is invoked synchronously; a factory
   * that throws becomes a rejected task and is logged. Never returns null in JS (there is
   * always an event loop); the type keeps Python's signature.
   */
  spawn(
    work: Promise<unknown> | (() => Promise<unknown>),
    options: { label?: string } = {},
  ): BackgroundTask | null {
    let promise: Promise<unknown>;
    try {
      promise = Promise.resolve(typeof work === "function" ? work() : work);
    } catch (err) {
      promise = Promise.reject(err);
    }
    const task: BackgroundTask = { label: options.label || `Task-${++taskCounter}`, promise };
    const settled = promise.then(
      () => {
        this.#tasks.delete(task);
      },
      (err: unknown) => {
        this.#tasks.delete(task);
        logger.error(
          "BackgroundTaskRegistry[%s]: task %s failed: %s",
          this.#name,
          task.label,
          err,
          logOpts({ excInfo: err }),
        );
      },
    );
    this.#tasks.set(task, settled);
    this.#waitUntil?.(settled);
    return task;
  }

  /**
   * Wait for all in-flight tasks to complete.
   *
   * @param timeout Max seconds to wait; null waits indefinitely. On timeout, outstanding tasks
   *   are left running and a warning is logged.
   */
  async drain(timeout: number | null = null): Promise<void> {
    if (this.#tasks.size === 0) return;
    const pending = [...this.#tasks];
    logger.debug("BackgroundTaskRegistry[%s]: draining %d task(s)", this.#name, pending.length);
    const all = Promise.all(pending.map(([, settled]) => settled));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await (timeout === null
        ? all
        : Promise.race([all, new Promise((r) => (timer = setTimeout(r, timeout * 1000)))]));
    } finally {
      clearTimeout(timer);
    }
    const still = pending.filter(([task]) => this.#tasks.has(task)).length;
    if (still > 0) {
      logger.warning(
        "BackgroundTaskRegistry[%s]: %d task(s) did not finish within %ss",
        this.#name,
        still,
        timeout,
      );
    }
  }

  /** Number of tasks currently in flight. */
  get pendingCount(): number {
    return this.#tasks.size;
  }

  /** Python `len(registry)`. */
  get size(): number {
    return this.#tasks.size;
  }
}
