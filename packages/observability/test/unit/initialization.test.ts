// TS-only: initializeObservability (spec 06 §2, §5.3). Configs are generated; the langfuse npm
// client is replaced by the recording FakeLangfuse.
import {
  getErrorReporter as getExceptionsHook,
  OrchestratorError,
  setErrorReporter,
} from "@shyftlabs/continuum-core";
import { captureLogs, captureStdio } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObservabilityConfig } from "../../src/config.js";
import * as er from "../../src/error-reporter.js";
import {
  initializeObservability,
  isInitialized,
  resetInitialization,
} from "../../src/initialization.js";
import { getProviderManager } from "../../src/provider-manager.js";
import { getProviderRegistry, LangfuseProvider } from "../../src/providers/index.js";
import { ensureLangfuseLoaded } from "../../src/providers/langfuse-client.js";
import { FakeLangfuse } from "./fake-langfuse.js";

vi.mock("langfuse", async () => ({ Langfuse: (await import("./fake-langfuse.js")).FakeLangfuse }));

const key = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
const maybeKey = fc.option(key, { nil: null });
const LOGGER = "continuum.observability.initialization";

beforeAll(async () => {
  await ensureLangfuseLoaded();
});
beforeEach(() => {
  captureStdio();
  FakeLangfuse.instances = [];
  resetInitialization();
  setErrorReporter(null);
});
afterEach(() => {
  resetInitialization();
  setErrorReporter(null);
});

describe("initializeObservability", () => {
  it("auto-detects Langfuse from the legacy fields only when enabled with both keys", () => {
    fc.assert(
      fc.property(fc.boolean(), maybeKey, maybeKey, (enabled, pk, sk) => {
        resetInitialization();
        const config = new ObservabilityConfig({ enabled, public_key: pk, secret_key: sk });
        const manager = initializeObservability(config);
        expect(manager).toBe(getProviderManager());
        expect(isInitialized()).toBe(true);
        const registered = Object.keys(getProviderRegistry().getAll());
        expect(registered).toEqual(enabled && pk && sk ? ["langfuse"] : []);
        expect(manager.isEnabled).toBe(registered.length > 0);
      }),
    );
  });

  it("parity: an explicit langfuse provider_configs entry only gates; the whole config is passed", () => {
    const logs = captureLogs({ logger: LOGGER });
    fc.assert(
      fc.property(key, key, maybeKey, maybeKey, (pk, sk, topPk, topSk) => {
        fc.pre(pk !== topPk && sk !== topSk);
        resetInitialization();
        logs.records.length = 0;
        const config = new ObservabilityConfig({
          providers: ["langfuse"],
          provider_configs: { langfuse: { public_key: pk, secret_key: sk } },
          public_key: topPk,
          secret_key: topSk,
          enabled: true,
        });
        initializeObservability(config);
        // provider_configs made it "configured", but the client is built from the top-level
        // keys (absent here when null), never from provider_configs
        const provider = getProviderRegistry().get("langfuse");
        expect(provider).toBeInstanceOf(LangfuseProvider);
        expect(provider?.config).toBe(config);
        const options = FakeLangfuse.instances.at(-1)?.options ?? {};
        expect(options.publicKey).toBe(topPk ?? undefined);
        expect(options.secretKey).toBe(topSk ?? undefined);
        expect(logs.text()).toEqual(["Initialized observability provider: langfuse"]);
      }),
    );
  });

  it("skips listed providers without config and rejects unknown ones", () => {
    const logs = captureLogs({ logger: LOGGER });
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z]{2,8}$/), { maxLength: 4 }),
        fc.boolean(),
        (names, withConfig) => {
          fc.pre(!names.includes("langfuse"));
          resetInitialization();
          logs.records.length = 0;
          const provider_configs = withConfig
            ? Object.fromEntries(names.map((n) => [n, { k: 1 }]))
            : {};
          initializeObservability(new ObservabilityConfig({ providers: names, provider_configs }));
          expect(getProviderRegistry().getAll()).toEqual({});
          const expected = names.flatMap((n) =>
            withConfig
              ? [
                  `Unknown provider: ${n}. Available providers: ['langfuse']`,
                  `Provider ${n} was created but is not enabled`,
                ]
              : [
                  `No configuration found for provider ${n}, skipping`,
                  `Provider ${n} was created but is not enabled`,
                ],
          );
          expect(logs.text()).toEqual(expected);
        },
      ),
    );
  });

  it("wires reportError into the exceptions hook", () => {
    fc.assert(
      fc.property(fc.string(), (msg) => {
        setErrorReporter(null);
        initializeObservability(new ObservabilityConfig({ enabled: false }));
        expect(getExceptionsHook()).toBe(er.reportError);
        const report = vi.spyOn(er.internals, "getErrorReporter").mockReturnValue({
          report: vi.fn(),
        } as unknown as er.ErrorReporter);
        const error = new OrchestratorError(msg);
        expect(report).toHaveBeenCalledOnce();
        expect(vi.mocked(report.mock.results[0]?.value.report).mock.calls[0]?.[0]).toBe(error);
        report.mockRestore();
      }),
    );
  });

  it("resetInitialization clears the flag and the global registry", () => {
    fc.assert(
      fc.property(key, key, (pk, sk) => {
        initializeObservability(
          new ObservabilityConfig({ enabled: true, public_key: pk, secret_key: sk }),
        );
        expect(isInitialized()).toBe(true);
        expect(getProviderRegistry().get("langfuse")).not.toBeNull();
        resetInitialization();
        expect(isInitialized()).toBe(false);
        expect(getProviderRegistry().getAll()).toEqual({});
      }),
    );
  });
});
