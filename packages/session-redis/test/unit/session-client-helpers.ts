// Helpers for the SessionClient tests that need the real RedisSessionProvider (05-WP7): spies on
// the client's module logger and error reporter (Python monkeypatches both), and Redis configs.
import { getLogger } from "@shyftlabs/continuum-core";
import {
  SessionConfig,
  type SessionConfigInit,
  sessionClientInternals,
} from "@shyftlabs/continuum-session";
import { type MockInstance, vi } from "vitest";
import { RedisSessionProvider } from "../../src/index.js";

export const STRONG_PASSWORD = "ut-strong-redis-pw-0123456789";

/** Spies on the `continuum.session.client` logger (Python replaces it with a MagicMock). */
type Spy = MockInstance<(...args: unknown[]) => void>;

export function spyClientLogger(): { warning: Spy; error: Spy; info: Spy } {
  const log = getLogger("continuum.session.client");
  return {
    warning: vi.spyOn(log, "warning") as unknown as Spy,
    error: vi.spyOn(log, "error") as unknown as Spy,
    info: vi.spyOn(log, "info") as unknown as Spy,
  };
}

/** Spy on the client's `report_error`. */
export const spyReportError = (): MockInstance<typeof sessionClientInternals.reportError> =>
  vi.spyOn(sessionClientInternals, "reportError");

/** A configured Redis session config (nothing listens; the probe and ops are stubbed per test). */
export const redisConfig = (init: SessionConfigInit = {}): SessionConfig =>
  new SessionConfig({
    enabled: true,
    redis_host: "localhost",
    redis_port: 6380,
    redis_password: STRONG_PASSWORD,
    ...init,
  });

/** Stub `RedisSessionProvider.aping` (Python `monkeypatch.setattr(..., "aping", AsyncMock(...))`). */
export const stubPing = (reachable: boolean): MockInstance<() => Promise<boolean>> =>
  vi.spyOn(RedisSessionProvider.prototype, "aping").mockResolvedValue(reachable);
