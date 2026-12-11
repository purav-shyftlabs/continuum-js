// TS-only: ProviderManager fan-out (spec 06 §2, §5.3; the Python suite has no direct tests).
// Generated registries of providers with random capabilities, enabled flags and outcomes.
import { captureLogs, captureStdio } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { __setForTests, getProviderManager, ProviderManager } from "../../src/provider-manager.js";
import {
  getProviderRegistry,
  ObservabilityProvider,
  ProviderCapabilities,
  ProviderRegistry,
} from "../../src/providers/index.js";

const CAPS = Object.values(ProviderCapabilities);
type Outcome = { result: string | null } | { throws: string };

/** Every method records its call and returns (or throws) the scripted outcome. */
class Scripted extends ObservabilityProvider {
  readonly calls: [string, unknown[]][] = [];
  constructor(
    name: string,
    readonly caps: ReadonlySet<string>,
    readonly outcome: Outcome,
    enabled: boolean,
  ) {
    super(name);
    this._enabled = enabled;
  }
  private run(method: string, args: unknown[]): unknown {
    this.calls.push([method, args]);
    if ("throws" in this.outcome) throw new Error(this.outcome.throws);
    return this.outcome.result;
  }
  supportsFeature(f: ProviderCapabilities): boolean {
    return this.caps.has(f);
  }
  trace(...a: unknown[]): unknown {
    return this.run("trace", a);
  }
  span(...a: unknown[]): unknown {
    return this.run("span", a);
  }
  generation(...a: unknown[]): unknown {
    return this.run("generation", a);
  }
  event(...a: unknown[]): unknown {
    return this.run("event", a);
  }
  score(...a: unknown[]): unknown {
    return this.run("score", a);
  }
  async flush(): Promise<void> {
    this.run("flush", []);
  }
  async shutdown(): Promise<void> {
    this.run("shutdown", []);
  }
  override async createPrompt(...a: unknown[]): Promise<unknown> {
    return this.run("createPrompt", a);
  }
  override async getPrompt(...a: unknown[]): Promise<unknown> {
    return this.run("getPrompt", a);
  }
  override async createDataset(...a: unknown[]): Promise<unknown> {
    return this.run("createDataset", a);
  }
  override async getDataset(...a: unknown[]): Promise<unknown> {
    return this.run("getDataset", a);
  }
  override async createDatasetItem(...a: unknown[]): Promise<unknown> {
    return this.run("createDatasetItem", a);
  }
}

const outcome: fc.Arbitrary<Outcome> = fc.oneof(
  fc.constant({ result: null }),
  fc.string({ minLength: 1 }).map((result) => ({ result })),
  fc.string().map((throws) => ({ throws })),
);
const providers = fc
  .uniqueArray(
    fc.record({
      name: fc.stringMatching(/^[a-z]{1,6}$/),
      caps: fc.subarray(CAPS),
      outcome,
      enabled: fc.boolean(),
    }),
    { selector: (p) => p.name, maxLength: 6 },
  )
  .map((specs) => {
    const registry = new ProviderRegistry();
    const list = specs.map((s) => new Scripted(s.name, new Set(s.caps), s.outcome, s.enabled));
    for (const p of list) registry.register(p.name, p);
    return { registry, list, manager: new ProviderManager(registry) };
  });

const resultOf = (p: Scripted) => ("result" in p.outcome ? p.outcome.result : null);

// method, capability, call, "stops at the first result"
const FAN_OUT: [string, ProviderCapabilities, (m: ProviderManager) => unknown, boolean][] = [
  ["trace", ProviderCapabilities.TRACE, (m) => m.trace("t", { user_id: "u" }), false],
  ["span", ProviderCapabilities.SPAN, (m) => m.span({ name: "s" }), false],
  ["generation", ProviderCapabilities.GENERATION, (m) => m.generation({ name: "g" }), false],
  ["event", ProviderCapabilities.EVENT, (m) => m.event({ name: "e" }), false],
  [
    "score",
    ProviderCapabilities.SCORE,
    (m) => m.score({ trace_id: "t", name: "s", value: 1 }),
    false,
  ],
  ["createPrompt", ProviderCapabilities.PROMPT_MANAGEMENT, (m) => m.createPrompt("p", "x"), false],
  ["getPrompt", ProviderCapabilities.PROMPT_MANAGEMENT, (m) => m.getPrompt("p"), true],
  ["createDataset", ProviderCapabilities.DATASET_MANAGEMENT, (m) => m.createDataset("d"), false],
  ["getDataset", ProviderCapabilities.DATASET_MANAGEMENT, (m) => m.getDataset("d"), true],
  [
    "createDatasetItem",
    ProviderCapabilities.DATASET_MANAGEMENT,
    (m) => m.createDatasetItem("d", { input: 1 }),
    false,
  ],
];

afterEach(() => {
  __setForTests(null);
});

describe("ProviderManager", () => {
  it("isEnabled and supportsFeature look at enabled providers only", () => {
    fc.assert(
      fc.property(providers, fc.constantFrom(...CAPS), ({ list, manager }, cap) => {
        const enabled = list.filter((p) => p.isEnabled);
        expect(manager.isEnabled).toBe(enabled.length > 0);
        expect(manager.supportsFeature(cap)).toBe(enabled.some((p) => p.caps.has(cap)));
      }),
    );
  });

  it.each(FAN_OUT)(
    "%s returns the first non-null result of the capable enabled providers",
    async (method, cap, call, stops) => {
      const logs = captureLogs({ logger: "continuum.observability.provider_manager" });
      await fc.assert(
        fc.asyncProperty(providers, async ({ list, manager }) => {
          logs.records.length = 0;
          const capable = list.filter((p) => p.isEnabled && p.caps.has(cap));
          const firstHit = capable.findIndex((p) => resultOf(p) != null);
          const expected = firstHit >= 0 ? resultOf(capable[firstHit] as Scripted) : null;
          expect(await call(manager)).toBe(expected);

          const asked = stops && firstHit >= 0 ? capable.slice(0, firstHit + 1) : capable;
          for (const p of list) {
            expect(p.calls.filter(([m]) => m === method)).toHaveLength(asked.includes(p) ? 1 : 0);
          }
          const failed = asked.filter((p) => "throws" in p.outcome);
          expect(logs.records.map((r) => (r.args as unknown[])[0])).toEqual(
            failed.map((p) => p.name),
          );
          expect(logs.records.every((r) => r.levelname === "WARNING" && r.excInfo)).toBe(true);
        }),
      );
    },
  );

  it("passes the Python keyword defaults to the providers", async () => {
    const registry = new ProviderRegistry();
    const p = new Scripted("p", new Set(CAPS), { result: null }, true);
    registry.register("p", p);
    const m = new ProviderManager(registry);
    m.trace("t");
    m.span({ name: "s" });
    await m.createPrompt("n", "x");
    await m.getPrompt("n");
    expect(p.calls).toEqual([
      ["trace", ["t", { public: false }]],
      ["span", [{ level: "DEFAULT", name: "s" }]],
      ["createPrompt", ["n", "x", { is_active: true }]],
      ["getPrompt", ["n", { cache_ttl_seconds: 60 }]],
    ]);
  });

  it("flush reaches enabled providers only, shutdown every provider; failures are logged", async () => {
    captureStdio();
    const logs = captureLogs({ logger: "continuum.observability.provider_manager" });
    await fc.assert(
      fc.asyncProperty(providers, async ({ list, manager }) => {
        logs.records.length = 0;
        await manager.flush();
        await manager.shutdown();
        for (const p of list) {
          const methods = p.calls.map(([m]) => m);
          expect(methods).toEqual(p.isEnabled ? ["flush", "shutdown"] : ["shutdown"]);
        }
        const failing = list.filter((p) => "throws" in p.outcome);
        expect(logs.text()).toEqual([
          ...failing
            .filter((p) => p.isEnabled)
            .map(
              (p) =>
                `Provider ${p.name} failed to flush: ${(p.outcome as { throws: string }).throws}`,
            ),
          ...failing.map(
            (p) =>
              `Provider ${p.name} failed to shutdown: ${(p.outcome as { throws: string }).throws}`,
          ),
        ]);
      }),
    );
  });

  it("getProviderManager is a singleton over the global registry", () => {
    const m = getProviderManager();
    expect(getProviderManager()).toBe(m);
    const p = new Scripted("glob", new Set(CAPS), { result: "x" }, true);
    getProviderRegistry().register("glob", p, true);
    try {
      expect(m.trace("t")).toBe("x");
    } finally {
      getProviderRegistry().unregister("glob");
    }
    const replacement = new ProviderManager(new ProviderRegistry());
    __setForTests(replacement);
    expect(getProviderManager()).toBe(replacement);
  });
});
