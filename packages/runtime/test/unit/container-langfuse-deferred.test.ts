// TS-only: the container's Langfuse client survives the start-up race. While the async `langfuse`
// import is pending the container used to cache null for good; it now retries on the next access
// and reuses the provider observabilityReady() registered (no second SDK client).
import {
  ensureLangfuseLoaded,
  getProvider,
  observabilityReady,
  resetInitialization,
} from "@shyftlabs/continuum-observability";
import { captureStdio } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
// Test hook, not in the barrel; the same module instance the barrel re-exports from.
import { _resetLangfuseLoader } from "../../../observability/src/providers/langfuse-client.js";
import { Container, ContainerConfig } from "../../src/index.js";

afterEach(async () => {
  resetInitialization();
  _resetLangfuseLoader();
  await ensureLangfuseLoaded();
});

const key = fc.stringMatching(/^[a-z0-9]{4,12}$/);

describe("Container Langfuse client and the async SDK import", () => {
  it("does not cache null while the import is pending; recovers with one SDK client", async () => {
    captureStdio();
    await fc.assert(
      fc.asyncProperty(key, key, async (pk, sk) => {
        resetInitialization();
        _resetLangfuseLoader(); // pending
        const c = new Container(
          new ContainerConfig({
            enableLangfuse: true,
            langfuseConfig: { enabled: true, public_key: `pk-${pk}`, secret_key: `sk-${sk}` },
          }),
        );
        expect(c.langfuseClient).toBeNull();
        expect(c.hasLangfuseClient()).toBe(false);
        expect(c._langfuseInitialized).toBe(false); // retried on the next access

        await observabilityReady();
        const provider = getProvider("langfuse") as { client: unknown } | null;
        expect(provider).not.toBeNull();
        expect(c.langfuseClient).toBe(provider?.client);
        expect(c.hasLangfuseClient()).toBe(true);
        // The retry reused the registered provider instead of building a second SDK client.
        expect(getProvider("langfuse")).toBe(provider);
        expect(c._langfuseInitialized).toBe(true);
      }),
      { numRuns: 5 },
    );
  });

  it("a ready SDK initializes on first access, as before", async () => {
    resetInitialization();
    await ensureLangfuseLoaded();
    const c = new Container(
      new ContainerConfig({
        enableLangfuse: true,
        langfuseConfig: { enabled: true, public_key: "pk-x", secret_key: "sk-x" },
      }),
    );
    expect(c.langfuseClient).not.toBeNull();
    expect(c._langfuseInitialized).toBe(true);
  });
});
