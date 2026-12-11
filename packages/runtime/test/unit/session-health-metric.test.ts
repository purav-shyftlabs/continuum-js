// Ported from tests/unit/test_session_health_metric.py @ continuum 2.1.0 (fa2f7de)
//
// The `session_persistence` health check (TestHealthCheck). The gauge half (TestMetric) is ported in
// packages/session-redis/test/unit/session-health-metric.test.ts.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getContainer, HealthCheck, HealthStatus, resetContainer } from "../../src/index.js";

describe("TestHealthCheck", () => {
  beforeEach(() => resetContainer());
  afterEach(() => resetContainer());

  for (const degraded of [true, false]) {
    const name = degraded
      ? "test_reports_degraded_when_client_degraded"
      : "test_reports_healthy_when_not_degraded";
    it(name, async () => {
      overrideSettings({ sessionEnabled: true });
      getContainer().setSessionClient({ persistenceDegraded: degraded } as never);

      const result = await new HealthCheck()._checkSessionPersistence();
      expect(result.status).toBe(degraded ? HealthStatus.DEGRADED : HealthStatus.HEALTHY);
      expect(result.details.persistence_degraded).toBe(degraded);
    });
  }

  it("test_disabled_is_healthy", async () => {
    overrideSettings({ sessionEnabled: false });
    const result = await new HealthCheck()._checkSessionPersistence();
    expect(result.status).toBe(HealthStatus.HEALTHY);
  });

  it("test_registered_by_default", () => {
    expect(new HealthCheck()._checks.has("session_persistence")).toBe(true);
  });

  it("test_does_not_create_session_client", async () => {
    overrideSettings({ sessionEnabled: true });
    expect(getContainer().hasSessionClient()).toBe(false);
    const result = await new HealthCheck()._checkSessionPersistence();
    expect(result.status).toBe(HealthStatus.HEALTHY);
    expect(getContainer().hasSessionClient()).toBe(false);
  });
});
