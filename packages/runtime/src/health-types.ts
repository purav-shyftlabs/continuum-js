// Result types of continuum/core/health.py: HealthStatus, HealthCheckResult, OverallHealthResult.
import { pyIsoformat, pyRound } from "@shyftlabs/continuum-core";

/** Health check status (Python `str` Enum). */
export const HealthStatus = {
  HEALTHY: "healthy",
  UNHEALTHY: "unhealthy",
  DEGRADED: "degraded",
  UNKNOWN: "unknown",
} as const;

/** A `HealthStatus` value. */
export type HealthStatus = (typeof HealthStatus)[keyof typeof HealthStatus];

const iso = (d: Date): string => pyIsoformat(d.getTime() * 1000);

/** Constructor fields of `HealthCheckResult`. */
export interface HealthCheckResultInit {
  name: string;
  status: HealthStatus;
  message?: string;
  latencyMs?: number;
  details?: Record<string, unknown>;
  checkedAt?: Date;
}

/** Result of a single health check. */
export class HealthCheckResult {
  name: string;
  status: HealthStatus;
  message: string;
  latencyMs: number;
  details: Record<string, unknown>;
  checkedAt: Date;

  constructor(init: HealthCheckResultInit) {
    this.name = init.name;
    this.status = init.status;
    this.message = init.message ?? "";
    this.latencyMs = init.latencyMs ?? 0.0;
    this.details = init.details ?? {};
    this.checkedAt = init.checkedAt ?? new Date();
  }

  /** Convert to a dictionary (snake_case keys, as Python). */
  toDict(): Record<string, unknown> {
    return {
      name: this.name,
      status: this.status,
      message: this.message,
      latency_ms: pyRound(this.latencyMs, 2),
      details: this.details,
      checked_at: iso(this.checkedAt),
    };
  }
}

/** Overall health status combining all checks. */
export class OverallHealthResult {
  status: HealthStatus;
  checks: HealthCheckResult[];
  totalLatencyMs: number;
  checkedAt: Date;

  constructor(init: {
    status: HealthStatus;
    checks: HealthCheckResult[];
    totalLatencyMs?: number;
    checkedAt?: Date;
  }) {
    this.status = init.status;
    this.checks = init.checks;
    this.totalLatencyMs = init.totalLatencyMs ?? 0.0;
    this.checkedAt = init.checkedAt ?? new Date();
  }

  /** Convert to a dictionary; duplicate check names collapse, last wins. */
  toDict(): Record<string, unknown> {
    return {
      status: this.status,
      total_latency_ms: pyRound(this.totalLatencyMs, 2),
      checked_at: iso(this.checkedAt),
      checks: Object.fromEntries(this.checks.map((c) => [c.name, c.toDict()])),
    };
  }
}

/** The overall status: all healthy (or none), else any unhealthy, else any degraded, else unknown. */
export function overallStatus(statuses: readonly HealthStatus[]): HealthStatus {
  if (statuses.every((s) => s === HealthStatus.HEALTHY)) return HealthStatus.HEALTHY;
  if (statuses.includes(HealthStatus.UNHEALTHY)) return HealthStatus.UNHEALTHY;
  if (statuses.includes(HealthStatus.DEGRADED)) return HealthStatus.DEGRADED;
  return HealthStatus.UNKNOWN;
}
