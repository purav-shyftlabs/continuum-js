// TS-only: regression: without provider credentials, Python 2.1.0's mem0 clients raise at init, so
// MemoryClient().is_enabled is False and memory is skipped. The TS provider used to initialise and
// send every call with an empty key (401). The expected decision and log line per setting
// combination come from the real Python (conformance/fixtures/memory/provider/init-credentials.json,
// generate_memory.py); fast-check draws the combinations and adds settings that must not matter.
import { readFileSync } from "node:fs";
import { MemoryClient, MemoryConfig, registerProvider } from "@shyftlabs/continuum-memory";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Mem0Provider, OPENAI_MISSING_CREDENTIALS } from "../../src/index.js";
import { fakeMemoryClass } from "./fakes.js";

interface Golden {
  id: string;
  input: {
    config: Record<string, unknown>;
    env: Record<string, string | null>;
    settings: { smart_gateway_url: string | null; smart_gateway_api_key: string | null };
  };
  expected: { outcome: { initialized?: true; message?: string }; logs: [string, string][] };
}

const GOLDEN: Golden[] = JSON.parse(
  readFileSync(
    new URL(
      "../../../../conformance/fixtures/memory/provider/init-credentials.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

/** Register a "mem0" provider over a stand-in Memory; `built` counts the Memories it constructed. */
function standInMem0(): { built: unknown[] } {
  const { cls, built } = fakeMemoryClass();
  registerProvider(
    "mem0",
    class extends Mem0Provider {
      constructor(config: MemoryConfig) {
        super(config, { memoryClass: cls });
      }
    },
  );
  return { built };
}

const setEnv = (vars: Record<string, string | null | undefined>): void => {
  for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v ?? undefined);
};

afterEach(() => registerProvider("mem0", Mem0Provider));

describe("MemoryClient without provider credentials (Python golden vectors)", () => {
  it("is enabled exactly when Python's is, and logs Python's error line", () => {
    expect(GOLDEN.length).toBeGreaterThan(0);
    const { built } = standInMem0();
    const logs = captureLogs({ logger: "continuum.memory", level: 30 });
    fc.assert(
      fc.property(
        fc.constantFrom(...GOLDEN),
        // Settings no credential check reads: they must not change the decision.
        fc.option(fc.stringMatching(/^[A-Za-z0-9]{1,16}$/), { nil: null }),
        fc.constantFrom("shared", "user", "agent", "conversation"),
        fc.integer({ min: 1, max: 20 }),
        (golden, anthropicKey, isolation, limit) => {
          const { config, env, settings } = golden.input;
          setEnv({ ...env, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? anthropicKey });
          overrideSettings({
            smartGatewayUrl: settings.smart_gateway_url,
            smartGatewayApiKey: settings.smart_gateway_api_key,
          });
          built.length = 0;
          logs.records.length = 0;
          const client = new MemoryClient({
            config: new MemoryConfig({
              ...config,
              memory_isolation: isolation,
              search_limit: limit,
            }),
          });
          const { outcome, logs: pyLogs } = golden.expected;
          const enabled = outcome.initialized === true;
          expect(client.isEnabled, golden.id).toBe(enabled);
          expect(built.length, "mem0 is built only when enabled").toBe(enabled ? 1 : 0);
          const provider = logs.records
            .filter((r) => r.name === "continuum.memory.providers.mem0")
            .map((r) => [r.levelname, r.getMessage()]);
          expect(provider, golden.id).toEqual(pyLogs);
          // TS's OrchestratorError.toString() appends " | Caused by: ..." where Python's str() stops.
          const client_ = logs.records
            .filter((r) => r.name === "continuum.memory.client")
            .map((r) => [r.levelname, r.getMessage().split(" | Caused by: ")[0]]);
          expect(client_).toEqual(
            enabled ? [] : [["ERROR", `Failed to initialize memory provider: ${outcome.message}`]],
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("the live-gate case: no OpenAI key and no gateway leaves memory disabled", () => {
    const { built } = standInMem0();
    const logs = captureLogs({ logger: "continuum.memory", level: 30 });
    setEnv({
      OPENAI_API_KEY: undefined,
      OPENROUTER_API_KEY: undefined,
      EMBEDDER_API_KEY: undefined,
    });
    overrideSettings({ smartGatewayUrl: null, smartGatewayApiKey: null });
    const client = new MemoryClient({
      config: new MemoryConfig({ enabled: true, qdrant_host: "localhost", embedder_api_key: null }),
    });
    expect(client.isEnabled).toBe(false);
    expect(built).toEqual([]);
    expect(logs.records.map((r) => [r.levelname, r.getMessage()])[0]).toEqual([
      "ERROR",
      `Failed to initialize Mem0Provider: ${OPENAI_MISSING_CREDENTIALS}`,
    ]);
  });
});
