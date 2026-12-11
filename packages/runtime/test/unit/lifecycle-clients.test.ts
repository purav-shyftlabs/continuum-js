// TS-only: lifecycle client steps against the real optional imports (spec 06 §4.2, §4.7): the
// @shyftlabs/continuum-temporal peer resolves, observability waits for the langfuse loader, a missing
// @temporalio/* peer takes the "not installed" branch, and signal listeners are registered once.
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrchestratorLifecycle } from "../../src/index.js";
import { initializeClients, lifecycleInternals } from "../../src/lifecycle-clients.js";

const loader = vi.hoisted(() => ({ done: false, release: () => {} }));

vi.mock("@shyftlabs/continuum-observability", async (orig) => {
  const manager = { isEnabled: true };
  return {
    ...(await orig<object>()),
    ObservabilityConfig: class {
      isConfigured = () => true;
    },
    ensureLangfuseLoaded: () =>
      new Promise<boolean>((resolve) => {
        loader.release = () => {
          loader.done = true;
          resolve(true);
        };
      }),
    // Mirrors LangfuseClient.initialize(): nothing is enabled while the import is still pending.
    initializeObservability: () => ({ isEnabled: loader.done && manager.isEnabled }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  loader.done = false;
});

describe("lifecycle clients", () => {
  it("resolves the real @shyftlabs/continuum-temporal module", async () => {
    const temporal = await lifecycleInternals.importTemporal();
    expect(typeof temporal.getTemporalClient).toBe("function");
    expect(typeof temporal.getWorkerManager).toBe("function");
  });

  it("tracks observability when the langfuse loader finishes after initialize starts", async () => {
    overrideSettings({ memoryEnabled: false, sessionEnabled: false, temporalEnabled: false });
    const components: string[] = [];
    const pending = initializeClients(components);
    await new Promise((r) => setTimeout(r, 0));
    expect(loader.done).toBe(false);
    loader.release();
    await pending;
    expect(components).toEqual(["observability"]);
  });

  it("logs a missing temporalio peer at debug level, and other connect errors as warnings", async () => {
    const logged = captureLogs();
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.string(), async (missing, msg) => {
        overrideSettings({ memoryEnabled: false, sessionEnabled: false, temporalEnabled: true });
        const err = Object.assign(new Error(msg), missing ? { code: "ERR_MODULE_NOT_FOUND" } : {});
        vi.spyOn(lifecycleInternals, "importTemporal").mockResolvedValue({
          getTemporalClient: () => ({
            connect: () => Promise.reject(err),
            disconnect: async () => {},
            isConnected: false,
          }),
          getWorkerManager: () => ({ isRunning: false, stop: async () => {} }),
        });
        const before = logged.text().length;
        const components: string[] = [];
        const pending = initializeClients(components);
        loader.release();
        await pending;
        expect(components).not.toContain("temporal");
        const text = logged.text().slice(before).join("\n");
        expect(text.includes("temporalio not installed, skipping Temporal init")).toBe(missing);
        expect(text.includes("Failed to connect to Temporal")).toBe(!missing);
        loader.done = false;
      }),
      { numRuns: 20 },
    );
  });

  it("registers signal listeners once per lifecycle", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), (n) => {
        vi.stubGlobal("Deno", undefined); // drive the process.on path on every runtime
        const on = vi.spyOn(process, "on").mockReturnValue(process);
        const lc = new OrchestratorLifecycle();
        for (let i = 0; i < n; i++) lc._setupSignalHandlers();
        expect(on.mock.calls.map((c) => c[0])).toEqual(["SIGTERM", "SIGINT"]);
        on.mockRestore();
      }),
      { numRuns: 10 },
    );
  });
});
