// Ported from tests/unit/test_session_health_metric.py @ continuum 2.1.0 (fa2f7de)
//
// The `session_persistence_degraded` gauge: 1.0 when the client falls back, 0.0 on a healthy
// Redis resolution. TestHealthCheck is in packages/runtime/test/unit/session-health-metric.test.ts.
import { SessionClient, sessionClientInternals } from "@shyftlabs/continuum-session";
import { describe, expect, it, vi } from "vitest";
import { RedisSessionProvider } from "../../src/index.js";
import { redisConfig, stubPing } from "./session-client-helpers.js";

function spyCollector() {
  const collector = { recordMetric: vi.fn(), increment: vi.fn() };
  vi.spyOn(sessionClientInternals, "getMetricsCollector").mockReturnValue(
    collector as unknown as ReturnType<typeof sessionClientInternals.getMetricsCollector>,
  );
  return collector;
}

describe("TestMetric", () => {
  it("test_degrade_emits_gauge_1", async () => {
    const collector = spyCollector();
    stubPing(false);
    const sc = new SessionClient({
      sessionConfig: redisConfig({ fallback_mode: "degrade" }),
      autoInitialize: false,
    });
    await sc.getOrCreateSession(null, "a");
    expect(collector.recordMetric).toHaveBeenCalledWith("session_persistence_degraded", 1.0);
  });

  it("test_healthy_resolution_emits_gauge_0", async () => {
    const collector = spyCollector();
    stubPing(true);
    vi.spyOn(RedisSessionProvider.prototype, "getOrCreateSession").mockResolvedValue("sess-1");
    const sc = new SessionClient({
      sessionConfig: redisConfig({ fallback_mode: "degrade" }),
      autoInitialize: false,
    });
    await sc.getOrCreateSession(null, "a");
    expect(collector.recordMetric).toHaveBeenCalledWith("session_persistence_degraded", 0.0);
  });
});
