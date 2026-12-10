// Ported from tests/unit/test_connectors_wiring.py @ continuum 2.1.0 (fa2f7de)
// TestContainerExposesConnectors needs the runtime container: packages/runtime/test/unit/connectors-wiring.test.ts.
import { describe, expect, it, vi } from "vitest";
import { BaseConnector } from "../../src/base.js";
import {
  getConnector,
  healthCheckAll,
  listConnectors,
  registerDefaultConnectors,
  unregisterConnector,
} from "../../src/registry.js";

const DEFAULTS = ["redis", "vector_store", "temporal", "langfuse"];
const clean = (): void => {
  for (const n of listConnectors()) unregisterConnector(n);
};

describe("TestDefaultRegistration", () => {
  it("test_registers_the_three_named_services", () => {
    clean();
    registerDefaultConnectors();
    expect(listConnectors()).toEqual([...DEFAULTS].sort());
    clean();
  });

  it("test_each_default_is_a_connector_with_describe", () => {
    clean();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    registerDefaultConnectors();
    for (const name of DEFAULTS) {
      const c = getConnector(name);
      expect(c).toBeInstanceOf(BaseConnector);
      const d = c.describe(); // must not touch the network
      expect(d.name).toBe(name);
      expect(Object.keys(d).slice(0, 4)).toEqual(["name", "enabled", "configured", "mode"]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    clean();
  });

  it("test_register_default_is_idempotent", () => {
    clean();
    registerDefaultConnectors();
    const first = getConnector("redis");
    registerDefaultConnectors(); // replace: true -> no duplicate error
    expect(listConnectors().filter((n) => n === "redis")).toHaveLength(1);
    expect(getConnector("redis")).not.toBe(first);
    expect(() => registerDefaultConnectors({ replace: false })).toThrow(
      "Connector 'redis' is already registered. Pass replace=True to override.",
    );
    clean();
  });
});

describe("TestHealthCheckAllSkipsDisabled", () => {
  it("test_disabled_connector_reported_not_probed", async (ctx) => {
    clean();
    registerDefaultConnectors();
    const temporal = getConnector("temporal");
    if (temporal.isEnabled) {
      clean();
      ctx.skip("temporal enabled in this environment");
    }
    const spies = DEFAULTS.map((n) => vi.spyOn(getConnector(n), "aping").mockResolvedValue(true));
    const report = await healthCheckAll();
    expect(Object.keys(report)).toEqual(DEFAULTS); // registration order
    expect(report.temporal).toEqual({ status: "disabled", mode: "disabled" });
    expect(spies[2]).not.toHaveBeenCalled();
    clean();
  });
});
