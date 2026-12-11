// Port of continuum/core/health.py: concurrent dependency health checks with timeouts.
import { pyFloatRepr, pyStr, settings } from "@shyftlabs/continuum-core";
import {
  checkLangfuse,
  checkLlm,
  checkMilvus,
  checkQdrant,
  checkRedis,
  checkSessionPersistence,
  checkTemporal,
} from "./health-checks.js";
import {
  HealthCheckResult,
  HealthStatus,
  OverallHealthResult,
  overallStatus,
} from "./health-types.js";
import { TimeoutError, withTimeout } from "./timeout.js";

/** An async health check; it should stop its I/O when `signal` aborts (on timeout). */
export type HealthCheckFn = (signal?: AbortSignal) => Promise<HealthCheckResult>;

/**
 * Health checker for all SDK dependencies: startup verification and health endpoint data.
 *
 * @example
 * const result = await new HealthCheck().checkAll();
 * if (result.status !== HealthStatus.HEALTHY) console.log(result.toDict());
 */
export class HealthCheck {
  /** Registered checks by name, in registration order. */
  _checks: Map<string, HealthCheckFn> = new Map();

  constructor() {
    this._registerDefaultChecks();
  }

  _registerDefaultChecks(): void {
    this._checks.set("redis", (signal) => this.checkRedis(signal));
    if (settings.vectorStoreProvider === "milvus") {
      this._checks.set("milvus", () => this.checkMilvus());
    } else {
      this._checks.set("qdrant", () => this.checkQdrant());
    }
    this._checks.set("langfuse", (signal) => this.checkLangfuse(signal));
    this._checks.set("llm", () => this.checkLlm());
    this._checks.set("temporal", () => this.checkTemporal());
    this._checks.set("session_persistence", () => this._checkSessionPersistence());
  }

  /** Register a custom health check. */
  registerCheck(name: string, checkFn: HealthCheckFn): void {
    this._checks.set(name, checkFn);
  }

  /** Run every registered check concurrently, each bounded by `timeout` seconds. */
  async checkAll(timeout = 10.0): Promise<OverallHealthResult> {
    const start = performance.now();
    const settled = await Promise.allSettled(
      [...this._checks].map(([name, fn]) => this._runCheckWithTimeout(name, fn, timeout)),
    );
    const checks = settled.map((r) =>
      r.status === "fulfilled"
        ? r.value
        : new HealthCheckResult({
            name: "unknown",
            status: HealthStatus.UNHEALTHY,
            message: `Check failed: ${pyStr(r.reason)}`,
          }),
    );
    return new OverallHealthResult({
      status: overallStatus(checks.map((c) => c.status)),
      checks,
      totalLatencyMs: performance.now() - start,
    });
  }

  async _runCheckWithTimeout(
    name: string,
    checkFn: HealthCheckFn,
    timeout: number,
  ): Promise<HealthCheckResult> {
    const controller = new AbortController();
    try {
      return await withTimeout(
        Promise.resolve().then(() => checkFn(controller.signal)),
        timeout * 1000,
      );
    } catch (e) {
      if (e instanceof TimeoutError) {
        controller.abort();
        return new HealthCheckResult({
          name,
          status: HealthStatus.UNHEALTHY,
          message: `Health check timed out after ${pyFloatRepr(timeout)}s`,
        });
      }
      return new HealthCheckResult({
        name,
        status: HealthStatus.UNHEALTHY,
        message: `Health check failed: ${pyStr(e)}`,
      });
    }
  }

  /** Whether session persistence degraded to in-memory; observes, never initializes. */
  _checkSessionPersistence(): Promise<HealthCheckResult> {
    return checkSessionPersistence();
  }

  /** Check Redis connectivity. */
  checkRedis(signal?: AbortSignal): Promise<HealthCheckResult> {
    return checkRedis(signal);
  }

  /** Check the configured vector store (Milvus or Qdrant). */
  checkVectorStore(): Promise<HealthCheckResult> {
    return settings.vectorStoreProvider === "milvus" ? this.checkMilvus() : this.checkQdrant();
  }

  /** Check Qdrant connectivity (legacy alias; use `checkVectorStore`). */
  checkQdrant(): Promise<HealthCheckResult> {
    return checkQdrant();
  }

  /** Check Milvus connectivity. */
  checkMilvus(): Promise<HealthCheckResult> {
    return checkMilvus();
  }

  /** Check Langfuse connectivity. */
  checkLangfuse(signal?: AbortSignal): Promise<HealthCheckResult> {
    return checkLangfuse(signal);
  }

  /** Check LLM provider configuration. */
  checkLlm(): Promise<HealthCheckResult> {
    return checkLlm();
  }

  /** Check Temporal connectivity. */
  checkTemporal(): Promise<HealthCheckResult> {
    return checkTemporal();
  }
}

let globalHealthChecker: HealthCheck | null = null;

/** The global health checker instance. */
export function getHealthChecker(): HealthCheck {
  globalHealthChecker ??= new HealthCheck();
  return globalHealthChecker;
}

/** Check all health with the global checker. */
export function checkAllHealth(timeout = 10.0): Promise<OverallHealthResult> {
  return getHealthChecker().checkAll(timeout);
}
