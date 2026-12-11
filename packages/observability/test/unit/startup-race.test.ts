// TS-only: the `langfuse` package is imported asynchronously, so an initializeObservability() that
// runs before the import settles (static imports, then an LLMClient or runner right away) cannot
// create the provider. It used to drop it for good, so every run in the process exported nothing.
// The call is now deferred and observabilityReady() finishes it; a missing package stays missing.
import { captureLogs, captureStdio } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObservabilityConfig } from "../../src/config.js";
import { traceAgent } from "../../src/decorators-agent.js";
import {
  initializeObservability,
  isObservabilityDeferred,
  observabilityReady,
  resetInitialization,
} from "../../src/initialization.js";
import { getProviderManager } from "../../src/provider-manager.js";
import { getProviderRegistry } from "../../src/providers/index.js";
import {
  _resetLangfuseLoader,
  ensureLangfuseLoaded,
  isLangfuseLoading,
} from "../../src/providers/langfuse-client.js";
import { FakeLangfuse } from "./fake-langfuse.js";

vi.mock("langfuse", async () => ({ Langfuse: (await import("./fake-langfuse.js")).FakeLangfuse }));

const key = fc.stringMatching(/^[a-z0-9]{4,16}$/);
const config = (pk: string, sk: string) =>
  new ObservabilityConfig({ enabled: true, public_key: `pk-${pk}`, secret_key: `sk-${sk}` });

beforeEach(() => {
  captureStdio();
  FakeLangfuse.instances = [];
  resetInitialization();
});
afterEach(async () => {
  resetInitialization();
  vi.doMock("langfuse", () => ({ Langfuse: FakeLangfuse }));
  _resetLangfuseLoader();
  await ensureLangfuseLoaded();
});

describe("start-up race with the async langfuse import", () => {
  it("an init while the import is pending is deferred, then finished by observabilityReady()", async () => {
    await fc.assert(
      fc.asyncProperty(key, key, async (pk, sk) => {
        resetInitialization();
        FakeLangfuse.instances = [];
        _resetLangfuseLoader(); // the import has not even started: pending
        expect(isLangfuseLoading()).toBe(true);
        const logs = captureLogs({ logger: "continuum.observability.initialization" });
        initializeObservability(config(pk, sk));
        expect(getProviderRegistry().get("langfuse")).toBeNull();
        expect(isObservabilityDeferred()).toBe(true);
        // Not a warning: the deferral is expected at start-up.
        expect(logs.records.filter((r) => r.levelname === "WARNING")).toEqual([]);

        await observabilityReady();
        expect(isObservabilityDeferred()).toBe(false);
        expect(getProviderManager().isEnabled).toBe(true);
        expect(FakeLangfuse.instances).toHaveLength(1);
        expect(FakeLangfuse.instances[0]?.options.publicKey).toBe(`pk-${pk}`);
        await observabilityReady(); // idempotent: no second SDK client
        expect(FakeLangfuse.instances).toHaveLength(1);
      }),
      { numRuns: 10 },
    );
  });

  it("concurrent waiters create one provider", async () => {
    _resetLangfuseLoader();
    initializeObservability(config("a1b2", "c3d4"));
    await Promise.all([observabilityReady(), observabilityReady(), observabilityReady()]);
    expect(FakeLangfuse.instances).toHaveLength(1);
  });

  it("missing package: nothing deferred, no provider, observabilityReady() is a no-op", async () => {
    _resetLangfuseLoader();
    vi.doMock("langfuse", () => {
      throw new Error("Cannot find package 'langfuse'");
    });
    expect(await ensureLangfuseLoaded()).toBe(false);
    initializeObservability(config("a1b2", "c3d4"));
    expect(isObservabilityDeferred()).toBe(false);
    await observabilityReady();
    expect(getProviderRegistry().get("langfuse")).toBeNull();
    expect(FakeLangfuse.instances).toHaveLength(0);
  });

  it("not configured: nothing is deferred", () => {
    _resetLangfuseLoader();
    initializeObservability(new ObservabilityConfig({ enabled: false }));
    expect(isObservabilityDeferred()).toBe(false);
  });

  it("traceAgent's new trace waits for the deferred provider", async () => {
    _resetLangfuseLoader();
    initializeObservability(config("a1b2", "c3d4"));
    const fn = traceAgent({ name: "agent" })(async () => "done");
    expect(await fn()).toBe("done");
    expect(FakeLangfuse.instances[0]?.trace).toHaveBeenCalledOnce();
  });
});
