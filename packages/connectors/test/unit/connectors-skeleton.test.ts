// Ported from tests/unit/test_connectors_skeleton.py @ continuum 2.1.0 (fa2f7de)
// A dummy connector validates the base contract and the registry / health aggregation.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BaseConnector, ConnectionMode } from "../../src/base.js";
import {
  getConnector,
  healthCheckAll,
  listConnectors,
  registerConnector,
  unregisterConnector,
} from "../../src/registry.js";

class DummyConnector extends BaseConnector<string> {
  override readonly name: string = "dummy";
  connectCalls = 0;

  constructor(
    private readonly opts: {
      enabled?: boolean;
      configured?: boolean;
      reachable?: boolean;
      mode?: ConnectionMode;
    } = {},
  ) {
    super();
  }

  get isEnabled(): boolean {
    return this.opts.enabled ?? true;
  }

  isConfigured(): boolean {
    return this.opts.configured ?? true;
  }

  get mode(): ConnectionMode {
    return this.opts.mode ?? ConnectionMode.CUSTOM;
  }

  async connect(): Promise<string> {
    this.connectCalls += 1;
    if (!(this.opts.reachable ?? true)) throw new Error("unreachable");
    return "client";
  }
}

const clean = (): void => {
  for (const n of listConnectors()) unregisterConnector(n);
};
beforeEach(clean);
afterEach(clean);

const modes = fc.constantFrom(...Object.values(ConnectionMode));
const names = fc.uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), {
  minLength: 1,
  maxLength: 6,
});

describe("TestBaseContract", () => {
  it("test_default_aping_true_when_connect_succeeds", async () => {
    expect(await new DummyConnector().aping()).toBe(true);
  });

  it("test_default_aping_false_and_quiet_when_connect_fails", async () => {
    // Never throws: false on any connect error.
    expect(await new DummyConnector({ reachable: false }).aping()).toBe(false);
  });

  it("test_describe_reports_common_fields", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), modes, (enabled, configured, mode) => {
        const d = new DummyConnector({ enabled, configured, mode }).describe();
        expect(Object.entries(d)).toEqual([
          ["name", "dummy"],
          ["enabled", enabled],
          ["configured", configured],
          ["mode", mode],
        ]);
      }),
    );
  });
});

describe("TestRegistry", () => {
  it("test_register_get_list", () => {
    fc.assert(
      fc.property(names, (ns) => {
        clean();
        const made = ns.map((n) => {
          const c = new DummyConnector();
          registerConnector(n, c);
          return c;
        });
        for (const [i, n] of ns.entries()) expect(getConnector(n)).toBe(made[i]);
        expect(listConnectors()).toEqual([...ns].sort());
      }),
      { numRuns: 30 },
    );
  });

  it("test_get_unknown_raises", () => {
    fc.assert(
      fc.property(names, fc.string({ maxLength: 8 }), (ns, missing) => {
        clean();
        fc.pre(!ns.includes(missing));
        for (const n of ns) registerConnector(n, new DummyConnector());
        expect(() => getConnector(missing)).toThrow(
          expect.objectContaining({
            name: "KeyError",
            message: `Unknown connector: '${missing}'. Available: ${[...ns].sort().join(", ")}`,
          }),
        );
      }),
      { numRuns: 30 },
    );
    clean();
    expect(() => getConnector("nope")).toThrow("Unknown connector: 'nope'. Available: none");
  });

  it("test_duplicate_register_raises_unless_replace", () => {
    registerConnector("dummy", new DummyConnector());
    expect(() => registerConnector("dummy", new DummyConnector())).toThrow(
      expect.objectContaining({
        name: "ValueError",
        message: "Connector 'dummy' is already registered. Pass replace=True to override.",
      }),
    );
    const fresh = new DummyConnector();
    registerConnector("dummy", fresh, { replace: true });
    expect(getConnector("dummy")).toBe(fresh);
  });
});

describe("TestHealthCheckAll", () => {
  it("test_aggregates_enabled_and_skips_disabled", async () => {
    const states = fc.record({ enabled: fc.boolean(), reachable: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(states, { minLength: 1, maxLength: 6 }), async (specs) => {
        clean();
        const conns = specs.map((s, i) => {
          const c = new DummyConnector(s);
          registerConnector(`c${i}`, c);
          return c;
        });
        const report = await healthCheckAll();
        expect(Object.keys(report)).toEqual(specs.map((_, i) => `c${i}`));
        specs.forEach((s, i) => {
          const r = report[`c${i}`];
          if (!s.enabled) {
            expect(r).toEqual({ status: "disabled", mode: "disabled" });
            // Disabled connectors are never probed (no connection attempt).
            expect(conns[i]?.connectCalls).toBe(0);
          } else {
            expect(r?.status).toBe(s.reachable ? "healthy" : "unhealthy");
            expect(Object.keys(r ?? {})).toEqual([
              "status",
              "name",
              "enabled",
              "configured",
              "mode",
            ]);
          }
        });
      }),
      { numRuns: 30 },
    );
  });
});
