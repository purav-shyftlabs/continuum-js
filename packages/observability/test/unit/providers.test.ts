// TS-only: provider base, registry and LangfuseProvider (spec 06 §2; the Python suite has no direct tests).
import { settings } from "@shyftlabs/continuum-core";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObservabilityConfig } from "../../src/config.js";
import {
  getProvider,
  getProviderRegistry,
  LangfuseProvider,
  ObservabilityProvider,
  ProviderCapabilities,
  ProviderRegistry,
  registerProvider,
} from "../../src/providers/index.js";
import { ensureLangfuseLoaded } from "../../src/providers/langfuse-client.js";
import { FakeLangfuse } from "./fake-langfuse.js";

vi.mock("langfuse", async () => ({ Langfuse: (await import("./fake-langfuse.js")).FakeLangfuse }));

const KEYS = { enabled: true, public_key: "pk-lf-1", secret_key: "sk-lf-1" };
const CAPS = Object.values(ProviderCapabilities);

/** A provider whose capabilities, flush and shutdown are chosen by the test. */
class StubProvider extends ObservabilityProvider {
  constructor(
    name: string,
    readonly caps: Set<string> = new Set(),
    readonly log: string[] = [],
    readonly fail = false,
  ) {
    super(name);
  }
  supportsFeature(feature: ProviderCapabilities): boolean {
    return this.caps.has(feature);
  }
  trace(): unknown {
    return null;
  }
  span(): unknown {
    return null;
  }
  generation(): unknown {
    return null;
  }
  event(): unknown {
    return null;
  }
  score(): unknown {
    return null;
  }
  async flush(): Promise<void> {
    this.log.push(`flush ${this.name}`);
    if (this.fail) throw new Error(`flush-${this.name}`);
  }
  async shutdown(): Promise<void> {
    this.log.push(`shutdown ${this.name}`);
    if (this.fail) throw new Error(`down-${this.name}`);
  }
}

const names = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 5 });

beforeAll(async () => {
  await ensureLangfuseLoaded();
});
beforeEach(() => {
  FakeLangfuse.instances = [];
});

describe("ObservabilityProvider", () => {
  it("prompt and dataset methods default to null; unsupported ones log at debug", async () => {
    const logs = captureLogs();
    await fc.assert(
      fc.asyncProperty(fc.subarray(CAPS), async (caps) => {
        logs.records.length = 0;
        const p = new StubProvider("stub", new Set(caps));
        expect(await p.createPrompt("n", "x")).toBeNull();
        expect(await p.getPrompt("n")).toBeNull();
        expect(await p.createDataset("d")).toBeNull();
        expect(await p.getDataset("d")).toBeNull();
        expect(await p.createDatasetItem("d", { input: 1 })).toBeNull();
        const lines = logs.text();
        const prompt = "Provider stub does not support prompt management";
        const dataset = "Provider stub does not support dataset management";
        expect(lines.filter((l) => l === prompt)).toHaveLength(
          caps.includes(ProviderCapabilities.PROMPT_MANAGEMENT) ? 0 : 2,
        );
        expect(lines.filter((l) => l === dataset)).toHaveLength(
          caps.includes(ProviderCapabilities.DATASET_MANAGEMENT) ? 0 : 3,
        );
      }),
    );
  });

  it("enable/disable toggle isEnabled; config defaults to {}", () => {
    const p = new StubProvider("s");
    expect(p.config).toEqual({});
    expect(p.isEnabled).toBe(true);
    p.disable();
    expect(p.isEnabled).toBe(false);
    p.enable();
    expect(p.isEnabled).toBe(true);
  });
});

describe("ProviderRegistry", () => {
  it("register/get/unregister/getAll keep insertion order", () => {
    fc.assert(
      fc.property(names, (ns) => {
        const r = new ProviderRegistry();
        const ps = ns.map((n) => new StubProvider(n));
        for (const [i, p] of ps.entries()) r.register(ns[i] as string, p);
        expect(Object.keys(r.getAll())).toEqual(ns);
        for (const [i, n] of ns.entries()) expect(r.get(n)).toBe(ps[i]);
        expect(r.unregister(ns[0] as string)).toBe(ps[0]);
        expect(r.unregister(ns[0] as string)).toBeNull();
        expect(r.get(ns[0] as string)).toBeNull();
        r.clear();
        expect(r.getAll()).toEqual({});
      }),
    );
  });

  it("a duplicate name throws ValueError unless overwrite", () => {
    fc.assert(
      fc.property(fc.string(), (name) => {
        const r = new ProviderRegistry();
        const a = new StubProvider(name);
        const b = new StubProvider(name);
        r.register(name, a);
        expect(() => r.register(name, b)).toThrow(
          expect.objectContaining({
            name: "ValueError",
            message: `Provider '${name}' already registered. Use overwrite=True to replace.`,
          }),
        );
        r.register(name, b, true);
        expect(r.get(name)).toBe(b);
      }),
    );
  });

  it("getEnabled filters on isEnabled", () => {
    fc.assert(
      fc.property(names, fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }), (ns, on) => {
        const r = new ProviderRegistry();
        ns.forEach((n, i) => {
          const p = new StubProvider(n);
          if (!on[i]) p.disable();
          r.register(n, p);
        });
        expect(Object.keys(r.getEnabled())).toEqual(ns.filter((_, i) => on[i]));
      }),
    );
  });

  it("flushAll/shutdownAll run every provider in order; failures are logged and skipped", async () => {
    const logs = captureLogs();
    await fc.assert(
      fc.asyncProperty(
        names,
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        async (ns, bad) => {
          logs.records.length = 0;
          const log: string[] = [];
          const r = new ProviderRegistry();
          ns.forEach((n, i) => {
            const p = new StubProvider(n, new Set(), log, bad[i]);
            if (i % 2) p.disable(); // disabled providers are flushed too
            r.register(n, p);
          });
          await r.flushAll();
          await r.shutdownAll();
          expect(log).toEqual([...ns.map((n) => `flush ${n}`), ...ns.map((n) => `shutdown ${n}`)]);
          const failed = ns.filter((_, i) => bad[i]);
          const lines = logs.text();
          for (const n of failed) {
            expect(lines).toContain(`Error flushing provider ${n}: flush-${n}`);
            expect(lines).toContain(`Error shutting down provider ${n}: down-${n}`);
          }
          expect(lines.filter((l) => l.startsWith("Shutdown provider: "))).toHaveLength(
            ns.length - failed.length,
          );
        },
      ),
    );
  });

  it("the global registry is one instance", () => {
    const p = new StubProvider("global-x");
    registerProvider("global-x", p);
    expect(getProviderRegistry()).toBe(getProviderRegistry());
    expect(getProvider("global-x")).toBe(p);
    getProviderRegistry().unregister("global-x");
  });
});

describe("LangfuseProvider", () => {
  it("supports every capability except streaming", () => {
    const p = new LangfuseProvider();
    for (const c of CAPS) {
      expect(p.supportsFeature(c)).toBe(c !== ProviderCapabilities.STREAMING);
    }
  });

  it("keeps the raw config and builds an ObservabilityConfig from a dict", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, noNaN: true }), (rate) => {
        const raw = { ...KEYS, sample_rate: rate };
        const p = new LangfuseProvider("lf", raw);
        expect(p.name).toBe("lf");
        expect(p.config).toBe(raw);
        expect(p.client.config.sample_rate).toBe(rate);
        expect(p.isEnabled).toBe(true);
        const cfg = new ObservabilityConfig(KEYS);
        expect(new LangfuseProvider("lf", cfg).client.config).toBe(cfg);
      }),
    );
  });

  it("an invalid dict warns and falls back to the settings defaults", () => {
    overrideSettings({ langfuseEnabled: false });
    const logs = captureLogs();
    fc.assert(
      fc.property(fc.double({ min: 1.0001, max: 100, noNaN: true }), (rate) => {
        logs.records.length = 0;
        const p = new LangfuseProvider("lf", { ...KEYS, sample_rate: rate });
        expect(
          logs.text().some((l) => l.startsWith("Failed to create ObservabilityConfig from dict: ")),
        ).toBe(true);
        expect(p.client.config.enabled).toBe(false);
        expect(p.isEnabled).toBe(false);
      }),
    );
  });

  it("disabled provider returns null for every call; enable() re-initializes", async () => {
    const p = new LangfuseProvider("lf", KEYS);
    p.disable();
    expect(p.trace("t")).toBeNull();
    expect(p.span({ name: "s" })).toBeNull();
    expect(p.generation({ name: "g" })).toBeNull();
    expect(p.event({ name: "e" })).toBeNull();
    expect(p.score({ trace_id: "t", name: "n", value: 1 })).toBeNull();
    expect(await p.createPrompt("p", "x", { labels: [] })).toBeNull();
    expect(await p.getPrompt("p")).toBeNull();
    expect(await p.createDataset("d")).toBeNull();
    expect(await p.getDataset("d")).toBeNull();
    expect(await p.createDatasetItem("d", { input: 1 })).toBeNull();
    expect(FakeLangfuse.instances[0]?.trace).not.toHaveBeenCalled();
    await p.shutdown();
    expect(p.isEnabled).toBe(false);
    p.enable();
    expect(p.isEnabled).toBe(true);
    expect(FakeLangfuse.instances).toHaveLength(2);
  });

  it("enabled provider delegates to the client", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const p = new LangfuseProvider("lf", KEYS);
    const sdk = FakeLangfuse.instances[0] as FakeLangfuse;
    expect(p.trace("t", { user_id: "u" })).toEqual({
      kind: "trace",
      body: expect.objectContaining({ userId: "u" }),
    });
    expect(await p.getDataset("d")).toEqual({ name: "d" });
    await p.flush();
    expect(sdk.flushAsync).toHaveBeenCalledTimes(1);
  });
});

describe("ObservabilityConfig", () => {
  it("reads the settings defaults at each construction", () => {
    overrideSettings({
      environment: settings.environment,
      langfuseFlushAt: settings.langfuseFlushAt,
    });
    fc.assert(
      fc.property(fc.string(), fc.nat(100), (env, at) => {
        Object.assign(settings, { environment: env, langfuseFlushAt: at });
        const c = new ObservabilityConfig({ flush_at: undefined });
        expect(c.environment).toBe(env);
        expect(c.flush_at).toBe(at);
      }),
    );
  });
});
