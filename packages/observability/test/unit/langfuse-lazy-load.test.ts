// TS-only: the `langfuse` SDK is imported when the client module loads only if the environment
// configures Langfuse (the default config's source). Otherwise the first initialize() of a configured
// client starts the import, reports "still loading" (as any initialize() before the import settles),
// and succeeds once it has; an unconfigured client never imports it.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

let loads = 0;

const key = fc.stringMatching(/^[a-z0-9]{4,16}$/);
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A fresh module graph whose `langfuse` import counts itself. */
async function fresh(env: Record<string, string>) {
  vi.resetModules();
  loads = 0;
  vi.doMock("langfuse", async () => {
    loads++;
    return { Langfuse: (await import("./fake-langfuse.js")).FakeLangfuse };
  });
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const client = await import("../../src/providers/langfuse-client.js");
  const { ObservabilityConfig } = await import("../../src/config.js");
  await settle();
  return { ...client, ObservabilityConfig };
}

afterEach(() => vi.unstubAllEnvs());

describe("langfuse import on demand", () => {
  it("imports on load when the environment configures Langfuse", async () => {
    await fc.assert(
      fc.asyncProperty(key, key, async (pk, sk) => {
        const m = await fresh({ LANGFUSE_PUBLIC_KEY: `pk-${pk}`, LANGFUSE_SECRET_KEY: `sk-${sk}` });
        expect(loads).toBe(1);
        expect(await m.ensureLangfuseLoaded()).toBe(true);
        expect(loads).toBe(1);
      }),
      { numRuns: 3 },
    );
  });

  it("otherwise imports on the first initialize of a configured client, then initializes", async () => {
    await fc.assert(
      fc.asyncProperty(key, key, async (pk, sk) => {
        const m = await fresh({ LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "" });
        expect(loads).toBe(0);
        new m.LangfuseClient(new m.ObservabilityConfig({ enabled: false }));
        await settle();
        expect(loads).toBe(0);
        const c = new m.LangfuseClient(
          new m.ObservabilityConfig({
            enabled: true,
            public_key: `pk-${pk}`,
            secret_key: `sk-${sk}`,
          }),
          false,
        );
        expect(c.initialize()).toBe(false);
        expect(await m.ensureLangfuseLoaded()).toBe(true);
        expect(loads).toBe(1);
        expect(c.initialize()).toBe(true);
      }),
      { numRuns: 3 },
    );
  });
});
