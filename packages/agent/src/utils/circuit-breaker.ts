// Port of continuum/agent/utils/circuit_breaker.py: protects against cascading failures.
// JS is single-threaded, so the Python lock is not needed.
import { pyFixed } from "@shyftlabs/continuum-core";

/** Circuit breaker states. */
export const CircuitState = {
  CLOSED: "closed",
  OPEN: "open",
  HALF_OPEN: "half_open",
} as const;
/** One of the {@link CircuitState} values. */
export type CircuitState = (typeof CircuitState)[keyof typeof CircuitState];

/** Raised when the circuit breaker is open and rejecting calls. */
export class CircuitBreakerOpen extends Error {
  static {
    CircuitBreakerOpen.prototype.name = "CircuitBreakerOpen";
  }
  /** Seconds until the breaker lets a probe call through. */
  remainingCooldown: number;
  constructor(remainingCooldown: number) {
    super(`Circuit breaker is open. Retry after ${pyFixed(remainingCooldown, 1)}s`);
    this.remainingCooldown = remainingCooldown;
  }
}

/** Options of {@link CircuitBreaker}. */
export interface CircuitBreakerOptions {
  /** Consecutive failures that open the breaker (default 5). */
  threshold?: number;
  /** Seconds the breaker stays open (default 60). */
  cooldown?: number;
  /** Monotonic clock in seconds (default `performance.now() / 1000`); injectable for tests. */
  now?: () => number;
}

/**
 * Simple circuit breaker that opens after N consecutive failures.
 *
 * Once open, all calls are rejected until the cooldown period elapses. After cooldown, a single
 * call is allowed through (half-open state). If it succeeds, the breaker closes; if it fails, it
 * re-opens.
 */
export class CircuitBreaker {
  private readonly threshold: number;
  private readonly cooldown: number;
  private readonly now: () => number;
  private failures = 0;
  private currentState: CircuitState = CircuitState.CLOSED;
  private openedAt: number | null = null;

  constructor(options: CircuitBreakerOptions = {}) {
    this.threshold = options.threshold ?? 5;
    this.cooldown = options.cooldown ?? 60;
    this.now = options.now ?? (() => performance.now() / 1000);
  }

  /** The current state; an OPEN breaker past its cooldown becomes HALF_OPEN. */
  get state(): CircuitState {
    if (
      this.currentState === CircuitState.OPEN &&
      this.openedAt !== null &&
      this.now() - this.openedAt >= this.cooldown
    ) {
      this.currentState = CircuitState.HALF_OPEN;
    }
    return this.currentState;
  }

  /** Consecutive failures recorded since the last success or reset. */
  get failureCount(): number {
    return this.failures;
  }

  /** Check if a call is allowed. Throws {@link CircuitBreakerOpen} if not. */
  check(): void {
    if (this.currentState !== CircuitState.OPEN) return;
    if (this.openedAt === null) {
      // OPEN without an opened-at time should not happen; let a probe through.
      this.currentState = CircuitState.HALF_OPEN;
      return;
    }
    const elapsed = this.now() - this.openedAt;
    if (elapsed >= this.cooldown) this.currentState = CircuitState.HALF_OPEN;
    else throw new CircuitBreakerOpen(Math.max(0, this.cooldown - elapsed));
  }

  /** Record a successful call, resetting the breaker to closed. */
  recordSuccess(): void {
    this.reset();
  }

  /** Record a failed call. Opens the breaker if the threshold is reached. */
  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.currentState = CircuitState.OPEN;
      this.openedAt = this.now();
    }
  }

  /** Manually reset the circuit breaker. */
  reset(): void {
    this.failures = 0;
    this.currentState = CircuitState.CLOSED;
    this.openedAt = null;
  }
}
