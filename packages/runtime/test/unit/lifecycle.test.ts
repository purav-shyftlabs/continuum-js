// TS-only: OrchestratorLifecycle (spec 06 §3.10, §4.7) over generated configurations: the
// validate_configuration matrix, the state machine, component tracking, shutdown callbacks and order,
// signal-handler registration per runtime, async dispose and the global manager.
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetLifecycleManager,
  ConfigValidationIssue,
  Container,
  getLifecycleManager,
  HealthCheckResult,
  HealthStatus,
  InitializationResult,
  initializeOrchestrator,
  LifecycleState,
  lifecycleInternals,
  OrchestratorLifecycle,
  OverallHealthResult,
  shutdownOrchestrator,
  validateConfiguration,
} from "../../src/index.js";
import { initializeClients, shutdownClients } from "../../src/lifecycle-clients.js";

const fake = vi.hoisted(() => ({
  calls: [] as string[],
  memInit: true,
  sessionInit: true,
  obsConfigured: true,
  obsEnabled: true,
  memEnabled: true,
}));

vi.mock("@shyftlabs/continuum-memory", async (orig) => ({
  ...(await orig<object>()),
  initializeGlobalMemory: () => fake.memInit,
  getGlobalMemoryClient: () => ({
    isEnabled: fake.memEnabled,
    config: {},
    close: async () => void fake.calls.push("memory.close"),
  }),
  resetGlobalMemory: () => void fake.calls.push("memory.reset"),
}));
vi.mock("@shyftlabs/continuum-session", async (orig) => ({
  ...(await orig<object>()),
  initializeGlobalSessionClient: () => fake.sessionInit,
}));
vi.mock("@shyftlabs/continuum-observability", async (orig) => {
  const manager = {
    get isEnabled() {
      return fake.obsEnabled;
    },
    _registry: { getEnabled: () => ({}) },
    flush: async () => void fake.calls.push("observability.flush"),
    shutdown: async () => void fake.calls.push("observability.shutdown"),
  };
  return {
    ...(await orig<object>()),
    ObservabilityConfig: class {
      isConfigured = () => fake.obsConfigured;
    },
    initializeObservability: () => manager,
    getProviderManager: () => manager,
  };
});

function temporalModule(opts: { connectFails?: boolean; running?: boolean } = {}) {
  return {
    getTemporalClient: () => ({
      connect: async () => {
        if (opts.connectFails) throw new Error("refused");
      },
      disconnect: async () => void fake.calls.push("temporal.disconnect"),
      isConnected: true,
    }),
    getWorkerManager: () => ({
      isRunning: opts.running ?? true,
      stop: async () => void fake.calls.push("temporal.stop"),
    }),
  };
}

const cleanConfig = { memoryEnabled: false, sessionEnabled: false, langfuseEnabled: false };

function healthOf(statuses: HealthStatus[]): OverallHealthResult {
  const checks = statuses.map(
    (status, i) => new HealthCheckResult({ name: `c${i}`, status, message: `m${i}` }),
  );
  return new OverallHealthResult({ status: HealthStatus.UNKNOWN, checks });
}

/** A lifecycle with a fake health checker and no-op client steps. */
function lifecycle(
  options: ConstructorParameters<typeof OrchestratorLifecycle>[0] = {},
  statuses: HealthStatus[] = [],
) {
  const lc = new OrchestratorLifecycle({ enableSignalHandlers: false, ...options });
  lc._healthChecker = { checkAll: vi.fn(async () => healthOf(statuses)) } as never;
  vi.spyOn(lc, "_initializeClients").mockResolvedValue();
  vi.spyOn(lc, "_logServiceConfigurations").mockReturnValue();
  vi.spyOn(lc, "_shutdownClients").mockResolvedValue();
  return lc;
}

beforeEach(() => {
  fake.calls.length = 0;
  Object.assign(fake, {
    memInit: true,
    sessionInit: true,
    obsConfigured: true,
    obsEnabled: true,
    memEnabled: true,
  });
  _resetLifecycleManager();
});
afterEach(() => _resetLifecycleManager());

describe("validateConfiguration", () => {
  const value = fc.option(
    fc.string({ minLength: 1 }).map((s) => `secret-${s}`),
    { nil: "" },
  );
  const config = fc.record({
    memoryEnabled: fc.boolean(),
    sessionEnabled: fc.boolean(),
    langfuseEnabled: fc.boolean(),
    qdrantHost: value,
    memoryLlmModel: value,
    embedderModel: value,
    sessionRedisHost: value,
    langfusePublicKey: value,
    langfuseSecretKey: value,
    openaiApiKey: value,
    anthropicApiKey: value,
    geminiApiKey: value,
    azureApiKey: value,
    defaultLlmModel: value,
  });

  it("reports each missing field for the enabled features, naming the field and never a value", () => {
    fc.assert(
      fc.property(config, (c) => {
        overrideSettings(c);
        const [errors, warnings] = validateConfiguration();
        const want = (on: boolean, field: string, message: string) =>
          on ? [`${field}: ${message}`] : [];
        expect(errors.map((e) => `${e.field}: ${e.message}`)).toEqual([
          ...want(
            c.memoryEnabled && !c.qdrantHost,
            "QDRANT_HOST",
            "Required when MEMORY_ENABLED=true",
          ),
          ...want(
            c.sessionEnabled && !c.sessionRedisHost,
            "SESSION_REDIS_HOST",
            "Required when SESSION_ENABLED=true",
          ),
          ...want(
            c.langfuseEnabled && !c.langfusePublicKey,
            "LANGFUSE_PUBLIC_KEY",
            "Required when LANGFUSE_ENABLED=true",
          ),
          ...want(
            c.langfuseEnabled && !c.langfuseSecretKey,
            "LANGFUSE_SECRET_KEY",
            "Required when LANGFUSE_ENABLED=true",
          ),
        ]);
        const noKey = !(c.openaiApiKey || c.anthropicApiKey || c.geminiApiKey || c.azureApiKey);
        expect(warnings.map((e) => `${e.field}: ${e.message}`)).toEqual([
          ...want(
            c.memoryEnabled && !c.memoryLlmModel,
            "MEMORY_LLM_MODEL",
            "Not set, will use default model for memory extraction",
          ),
          ...want(
            c.memoryEnabled && !c.embedderModel,
            "EMBEDDER_MODEL",
            "Not set, will use default embedder",
          ),
          ...want(
            noKey,
            "LLM_API_KEY",
            "No LLM API key configured (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.)",
          ),
          ...want(
            !c.defaultLlmModel,
            "DEFAULT_LLM_MODEL",
            "Not set, will need to specify model in each request",
          ),
        ]);
        for (const e of errors) expect(String(e)).toBe(`[ERROR] ${e.field}: ${e.message}`);
        for (const w of warnings) expect(String(w)).toBe(`[WARNING] ${w.field}: ${w.message}`);
        const rendered = [...errors, ...warnings].map(String).join(" ");
        for (const v of Object.values(c))
          if (typeof v === "string" && v) expect(rendered).not.toContain(v);
      }),
      { numRuns: 200 },
    );
  });

  it("ConfigValidationIssue defaults to severity error", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (f, m) => {
        expect(String(new ConfigValidationIssue(f, m))).toBe(`[ERROR] ${f}: ${m}`);
      }),
    );
  });
});

describe("OrchestratorLifecycle.initialize", () => {
  it("returns a warning on a second initialize and refuses one in progress", async () => {
    overrideSettings(cleanConfig);
    const lc = lifecycle();
    let release!: () => void;
    (lc._healthChecker.checkAll as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => (release = () => r(healthOf([])))),
    );
    const first = lc.initialize();
    expect(lc.state).toBe(LifecycleState.INITIALIZING);
    const during = await lc.initialize();
    expect([during.success, during.state, during.errors]).toEqual([
      false,
      "initializing",
      ["Initialization already in progress"],
    ]);
    release();
    expect((await first).success).toBe(true);
    expect(lc.isRunning).toBe(true);
    const again = await lc.initialize();
    expect([again.success, again.state, again.warnings]).toEqual([
      true,
      "running",
      ["SDK already initialized"],
    ]);
  });

  it("fails on configuration errors only with failOnUnhealthy, before any health check", async () => {
    for (const failOnUnhealthy of [true, false]) {
      overrideSettings({ ...cleanConfig, sessionEnabled: true, sessionRedisHost: "" });
      const lc = lifecycle({ failOnUnhealthy });
      const result = await lc.initialize();
      expect(result.errors).toEqual([
        "[ERROR] SESSION_REDIS_HOST: Required when SESSION_ENABLED=true",
      ]);
      expect(result.success).toBe(!failOnUnhealthy);
      expect(lc.state).toBe(failOnUnhealthy ? LifecycleState.FAILED : LifecycleState.RUNNING);
      expect(lc._healthChecker.checkAll).toHaveBeenCalledTimes(failOnUnhealthy ? 0 : 1);
      expect(lc._initializeClients).toHaveBeenCalledTimes(failOnUnhealthy ? 0 : 1);
    }
  });

  it("sorts health checks into errors and warnings, failing only with failOnUnhealthy", async () => {
    const statuses = fc.array(fc.constantFrom(...Object.values(HealthStatus)), { maxLength: 6 });
    await fc.assert(
      fc.asyncProperty(statuses, fc.boolean(), async (st, failOnUnhealthy) => {
        overrideSettings(cleanConfig);
        const lc = lifecycle({ failOnUnhealthy }, st);
        const result = await lc.initialize();
        const msgs = (keep: (s: HealthStatus) => boolean) =>
          st.flatMap((s, i) => (keep(s) ? [`c${i}: m${i}`] : []));
        const unhealthy = (s: HealthStatus) => s === HealthStatus.UNHEALTHY;
        const failed = failOnUnhealthy && st.some(unhealthy);
        expect(result.errors).toEqual(failOnUnhealthy ? msgs(unhealthy) : []);
        expect(result.warnings.filter((w) => /^c\d/.test(w))).toEqual(
          msgs((s) => s === HealthStatus.DEGRADED || (!failOnUnhealthy && unhealthy(s))),
        );
        expect(result.success).toBe(!failed);
        expect(result.state).toBe(failed ? "failed" : "running");
        expect(result.health?.checks).toHaveLength(st.length);
      }),
      { numRuns: 50 },
    );
  });

  it("skips the health check without verifyConnections", async () => {
    overrideSettings(cleanConfig);
    const lc = lifecycle({ verifyConnections: false });
    const result = await lc.initialize();
    expect(result.health).toBeNull();
    expect(lc._healthChecker.checkAll).not.toHaveBeenCalled();
  });

  it("turns an unexpected error into FAILED with the error text", async () => {
    overrideSettings(cleanConfig);
    const lc = lifecycle();
    vi.mocked(lc._initializeClients).mockRejectedValue(new Error("boom"));
    const result = await lc.initialize();
    expect([result.success, lc.state]).toEqual([false, LifecycleState.FAILED]);
    expect(result.errors.at(-1)).toBe("Initialization error: boom");
  });

  it("InitializationResult.toDict has the Python keys", () => {
    const d = new InitializationResult({ success: true, state: LifecycleState.RUNNING }).toDict();
    expect(Object.keys(d)).toEqual([
      "success",
      "state",
      "health",
      "errors",
      "warnings",
      "initialized_at",
    ]);
    expect(d.initialized_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}\+00:00$/);
  });
});

describe("component tracking", () => {
  it("records exactly the components that came up, in order", async () => {
    const flags = fc.record({
      obsConfigured: fc.boolean(),
      obsEnabled: fc.boolean(),
      memoryEnabled: fc.boolean(),
      memInit: fc.boolean(),
      sessionEnabled: fc.boolean(),
      sessionInit: fc.boolean(),
      temporalEnabled: fc.boolean(),
      temporal: fc.constantFrom("ok", "connect-fails", "not-installed"),
    });
    await fc.assert(
      fc.asyncProperty(flags, async (f) => {
        Object.assign(fake, f);
        overrideSettings({
          memoryEnabled: f.memoryEnabled,
          sessionEnabled: f.sessionEnabled,
          temporalEnabled: f.temporalEnabled,
        });
        vi.spyOn(lifecycleInternals, "importTemporal").mockImplementation(async () => {
          if (f.temporal === "not-installed") throw new Error("Cannot find module");
          return temporalModule({ connectFails: f.temporal === "connect-fails" });
        });
        const components: string[] = [];
        await initializeClients(components);
        expect(components).toEqual([
          ...(f.obsConfigured && f.obsEnabled ? ["observability"] : []),
          ...(f.memoryEnabled && f.memInit ? ["memory"] : []),
          ...(f.sessionEnabled && f.sessionInit ? ["session"] : []),
          ...(f.temporalEnabled && f.temporal === "ok" ? ["temporal"] : []),
        ]);
      }),
      { numRuns: 60 },
    );
  });
});

describe("OrchestratorLifecycle.shutdown", () => {
  it("is ignored unless running", async () => {
    for (const state of Object.values(LifecycleState).filter((s) => s !== "running")) {
      const lc = lifecycle();
      lc._state = state;
      await lc.shutdown();
      expect(lc.state).toBe(state);
      expect(lc._shutdownClients).not.toHaveBeenCalled();
    }
  });

  it("runs callbacks concurrently and moves on after shutdownTimeout", async () => {
    vi.useFakeTimers();
    try {
      const logged = captureLogs();
      const lc = lifecycle({ shutdownTimeout: 0.5 });
      lc._state = LifecycleState.RUNNING;
      const started: number[] = [];
      lc.registerShutdownCallback(async () => void started.push(1));
      lc.registerShutdownCallback(() => {
        started.push(2);
        throw new Error("sync throw");
      });
      lc.registerShutdownCallback(() => new Promise<void>(() => started.push(3)));
      const done = lc.shutdown();
      expect(lc.state).toBe(LifecycleState.SHUTTING_DOWN);
      await vi.advanceTimersByTimeAsync(500);
      await done;
      expect(started).toEqual([1, 2, 3]);
      expect(logged.text()).toContain("Shutdown callbacks timed out after 0.5s");
      expect(lc._shutdownClients).toHaveBeenCalledOnce();
      expect(lc.state).toBe(LifecycleState.SHUTDOWN);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends in SHUTDOWN even when a client step throws", async () => {
    const lc = lifecycle();
    lc._state = LifecycleState.RUNNING;
    vi.mocked(lc._shutdownClients).mockRejectedValue(new Error("x"));
    await lc.shutdown();
    expect(lc.state).toBe(LifecycleState.SHUTDOWN);
  });

  it("closes clients in order: observability unless shared, temporal, container, global memory", async () => {
    const components = fc.subarray(["observability", "memory", "session", "temporal"]);
    await fc.assert(
      fc.asyncProperty(components, fc.boolean(), fc.boolean(), async (comps, shared, running) => {
        fake.calls.length = 0;
        overrideSettings({ sharedServicesEnabled: shared });
        vi.spyOn(lifecycleInternals, "importTemporal").mockResolvedValue(
          temporalModule({ running }),
        );
        vi.spyOn(Container.prototype, "shutdown").mockImplementation(
          async () => void fake.calls.push("container"),
        );
        await shutdownClients(comps);
        expect(fake.calls).toEqual([
          ...(comps.includes("observability") && !shared
            ? ["observability.flush", "observability.shutdown"]
            : []),
          ...(comps.includes("temporal")
            ? [...(running ? ["temporal.stop"] : []), "temporal.disconnect"]
            : []),
          "container",
          ...(comps.includes("memory") ? ["memory.close", "memory.reset"] : []),
        ]);
      }),
      { numRuns: 60 },
    );
  });
});

describe("signal handlers", () => {
  const SIGNALS = ["SIGTERM", "SIGINT"];
  // These tests drive the process.on path; under Deno the code would take Deno.addSignalListener.
  beforeEach(() => vi.stubGlobal("Deno", undefined));

  it("registers SIGTERM and SIGINT with process.on, and a signal shuts down", async () => {
    const on = vi.spyOn(process, "on").mockReturnValue(process);
    const lc = lifecycle();
    lc._state = LifecycleState.RUNNING;
    lc._setupSignalHandlers();
    expect(on.mock.calls.map((c) => c[0])).toEqual(SIGNALS);
    const [[, onSigterm]] = on.mock.calls as unknown as [[string, () => void]];
    onSigterm();
    await vi.waitFor(() => expect(lc.state).toBe(LifecycleState.SHUTDOWN));
  });

  it("uses Deno.addSignalListener on Deno", () => {
    const addSignalListener = vi.fn();
    vi.stubGlobal("Deno", { addSignalListener });
    const on = vi.spyOn(process, "on").mockReturnValue(process);
    lifecycle()._setupSignalHandlers();
    expect(addSignalListener.mock.calls.map((c) => c[0])).toEqual(SIGNALS);
    expect(on).not.toHaveBeenCalled();
  });

  it("falls back to a beforeExit hook when registration throws", () => {
    vi.spyOn(process, "on").mockImplementation(() => {
      throw new Error("not supported");
    });
    const once = vi.spyOn(process, "once").mockReturnValue(process);
    const logged = captureLogs();
    lifecycle()._setupSignalHandlers();
    expect(once.mock.calls.map((c) => c[0])).toEqual(["beforeExit"]);
    expect(logged.text()).toContain("Atexit handler registered");
  });

  it("skips runtimes without signals", () => {
    const logged = captureLogs();
    const lc = lifecycle();
    vi.stubGlobal("process", {});
    try {
      lc._setupSignalHandlers();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(logged.text()).toContain("Signal handlers not supported in this runtime");
  });

  it("registers nothing when disabled", async () => {
    overrideSettings(cleanConfig);
    const lc = lifecycle({ enableSignalHandlers: false });
    const setup = vi.spyOn(lc, "_setupSignalHandlers");
    await lc.initialize();
    expect(setup).not.toHaveBeenCalled();
  });

  it("ignores a signal once shutdown started", async () => {
    const lc = lifecycle();
    lc._state = LifecycleState.SHUTTING_DOWN;
    const shutdown = vi.spyOn(lc, "shutdown");
    await lc._signalHandler("SIGINT");
    expect(shutdown).not.toHaveBeenCalled();
  });

  // Left installed, the listeners disable Node's default exit, so a process with an open shared
  // Redis socket could only be stopped with SIGKILL after shutdown.
  it("removes its listeners when shutdown ends, on the success and the error path", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.boolean(), async (setups, fail) => {
        // Spies, not process.listenerCount: Deno's node:process does not count signal listeners.
        const on = vi.spyOn(process, "on").mockReturnValue(process);
        const off = vi.spyOn(process, "off").mockReturnValue(process);
        const lc = lifecycle();
        lc._state = LifecycleState.RUNNING;
        for (let i = 0; i < setups; i++) lc._setupSignalHandlers();
        expect(on.mock.calls.map((c) => c[0])).toEqual(SIGNALS);
        vi.spyOn(lc, "_shutdownClients").mockImplementation(async () => {
          if (fail) throw new Error("boom");
        });
        await lc.shutdown();
        expect(lc.state).toBe(LifecycleState.SHUTDOWN);
        expect(off.mock.calls).toEqual(on.mock.calls);
        expect(lc._signalHandlersRegistered).toBe(false);
        on.mockRestore();
        off.mockRestore();
      }),
      { numRuns: 20 },
    );
  });

  it("removes Deno signal listeners at shutdown", async () => {
    const addSignalListener = vi.fn();
    const removeSignalListener = vi.fn();
    vi.stubGlobal("Deno", { addSignalListener, removeSignalListener });
    const lc = lifecycle();
    lc._state = LifecycleState.RUNNING;
    lc._setupSignalHandlers();
    await lc.shutdown();
    expect(removeSignalListener.mock.calls).toEqual(addSignalListener.mock.calls);
  });
});

describe("async dispose", () => {
  it("enter() throws only when initialization failed with failOnUnhealthy", async () => {
    for (const failOnUnhealthy of [true, false]) {
      overrideSettings({ ...cleanConfig, sessionEnabled: true, sessionRedisHost: "" });
      const lc = lifecycle({ failOnUnhealthy });
      const entered = lc.enter();
      if (failOnUnhealthy) {
        await expect(entered).rejects.toThrow(
          "SDK initialization failed: ['[ERROR] SESSION_REDIS_HOST: Required when SESSION_ENABLED=true']",
        );
      } else {
        expect(await entered).toBe(lc);
        await lc[Symbol.asyncDispose]();
        expect(lc.state).toBe(LifecycleState.SHUTDOWN);
      }
    }
  });
});

describe("global lifecycle manager", () => {
  it("honours the options only on the first call", () => {
    const opts = fc.record({
      shutdownTimeout: fc.double({ min: 0.1, max: 60, noNaN: true }),
      failOnUnhealthy: fc.boolean(),
      verifyConnections: fc.boolean(),
      enableSignalHandlers: fc.boolean(),
    });
    fc.assert(
      fc.property(opts, opts, (a, b) => {
        _resetLifecycleManager();
        const first = getLifecycleManager(a);
        expect(getLifecycleManager(b)).toBe(first);
        expect([
          first._shutdownTimeout,
          first._failOnUnhealthy,
          first._verifyConnections,
          first._enableSignalHandlers,
        ]).toEqual([
          a.shutdownTimeout,
          a.failOnUnhealthy,
          a.verifyConnections,
          a.enableSignalHandlers,
        ]);
      }),
    );
  });

  it("initializeOrchestrator passes only failOnUnhealthy and verifyConnections", async () => {
    const init = vi
      .spyOn(OrchestratorLifecycle.prototype, "initialize")
      .mockResolvedValue(
        new InitializationResult({ success: true, state: LifecycleState.RUNNING }),
      );
    await initializeOrchestrator({ failOnUnhealthy: true, verifyConnections: false });
    const lc = getLifecycleManager({ shutdownTimeout: 99 });
    expect([
      lc._failOnUnhealthy,
      lc._verifyConnections,
      lc._shutdownTimeout,
      lc._enableSignalHandlers,
    ]).toEqual([true, false, 10.0, true]);
    expect(init).toHaveBeenCalledOnce();
  });

  it("shutdownOrchestrator is a no-op without a global manager", async () => {
    const shutdown = vi.spyOn(OrchestratorLifecycle.prototype, "shutdown");
    await shutdownOrchestrator();
    expect(shutdown).not.toHaveBeenCalled();
    getLifecycleManager();
    await shutdownOrchestrator();
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
