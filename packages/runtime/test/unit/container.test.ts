// TS-only: Container behaviour from spec 06 §3.10 (lazy init, gating, shutdown order, timeouts,
// reset, System One, global reset, locator), checked over generated configurations.
import { locateContainer } from "@shyftlabs/continuum-core";
import {
  getGlobalMemoryClient,
  initializeGlobalMemory,
  MemoryConfig,
} from "@shyftlabs/continuum-memory";
import {
  getGlobalSessionClient,
  initializeGlobalSessionClient,
  SessionConfig,
} from "@shyftlabs/continuum-session";
import { registerBackend } from "@shyftlabs/continuum-system-one";
import {
  captureLogs,
  overrideSettings,
  useCleanSystemOneState,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Container, ContainerConfig, getContainer, resetContainer } from "../../src/index.js";
import { useFreshContainer } from "../helpers/fresh-container.js";

const flags = fc.record({
  autoInitialize: fc.boolean(),
  enableMemory: fc.boolean(),
  enableSession: fc.boolean(),
  enableLangfuse: fc.boolean(),
});

// A container whose lazy initializers are spies that install sentinel clients.
function spiedContainer(config: ContainerConfig) {
  const c = new Container(config);
  const sentinel = {
    memory: { isEnabled: true, close: vi.fn(async () => {}) },
    session: { provider: { name: "p" } },
    langfuse: { flush: vi.fn(), shutdown: vi.fn() },
  };
  const init = {
    llm: vi.spyOn(c, "_initializeLlmClient").mockImplementation(() => {
      c._llmClient = {} as never;
      c._llmInitialized = true;
    }),
    memory: vi.spyOn(c, "_initializeMemoryClient").mockImplementation(() => {
      c._memoryClient = sentinel.memory as never;
      c._memoryInitialized = true;
    }),
    session: vi.spyOn(c, "_initializeSessionClient").mockImplementation(() => {
      c._sessionClient = sentinel.session as never;
      c._sessionInitialized = true;
    }),
    langfuse: vi.spyOn(c, "_initializeLangfuseClient").mockImplementation(() => {
      c._langfuseClient = sentinel.langfuse;
      c._langfuseInitialized = true;
    }),
  };
  return { c, sentinel, init };
}

describe("Container accessors", () => {
  it("gates every client on its enable_* flag and initializes lazily once", () => {
    fc.assert(
      fc.property(flags, (f) => {
        const { c, sentinel, init } = spiedContainer(new ContainerConfig(f));
        for (let i = 0; i < 2; i++) {
          expect(c.memoryClient).toBe(f.enableMemory && f.autoInitialize ? sentinel.memory : null);
          expect(c.sessionClient).toBe(
            f.enableSession && f.autoInitialize ? sentinel.session : null,
          );
          expect(c.sessionProvider).toBe(
            f.enableSession && f.autoInitialize ? sentinel.session.provider : null,
          );
          expect(c.langfuseClient).toBe(
            f.enableLangfuse && f.autoInitialize ? sentinel.langfuse : null,
          );
        }
        expect(init.memory).toHaveBeenCalledTimes(f.enableMemory && f.autoInitialize ? 1 : 0);
        expect(init.session).toHaveBeenCalledTimes(f.enableSession && f.autoInitialize ? 1 : 0);
        expect(init.langfuse).toHaveBeenCalledTimes(f.enableLangfuse && f.autoInitialize ? 1 : 0);
        expect(c.hasMemoryClient()).toBe(f.enableMemory && f.autoInitialize);
        expect(c.hasSessionClient()).toBe(f.enableSession && f.autoInitialize);
        expect(c.hasLangfuseClient()).toBe(f.enableLangfuse && f.autoInitialize);
        // tracing_manager keys off enable_langfuse
        if (!f.enableLangfuse) expect(c.tracingManager).toBeNull();
      }),
      { numRuns: 32 },
    );
  });

  it("raises the Python message when the LLM client is missing", () => {
    const c = new Container(new ContainerConfig({ autoInitialize: false }));
    expect(() => c.llmClient).toThrow("LLM client not initialized. Call set_llm_client() first.");
    expect(c.hasLlmClient()).toBe(false);
  });

  it("set_* makes a client available whatever the auto-init flag; has_* follows enable_* and is_enabled", () => {
    fc.assert(
      fc.property(flags, fc.boolean(), (f, memEnabled) => {
        const c = new Container(new ContainerConfig({ ...f, autoInitialize: false }));
        const llm = { chat: vi.fn() };
        const mem = { isEnabled: memEnabled };
        const session = { setProvider: vi.fn() };
        const provider = { name: "p" };
        c.setLlmClient(llm as never);
        c.setMemoryClient(mem as never);
        c.setSessionClient(session as never, provider as never);
        c.setToolExecutor({} as never);
        expect(c.llmClient).toBe(llm);
        expect(c.hasLlmClient()).toBe(true);
        expect(c.memoryClient).toBe(f.enableMemory ? mem : null);
        expect(c.hasMemoryClient()).toBe(f.enableMemory && memEnabled);
        expect(c.sessionClient).toBe(f.enableSession ? session : null);
        expect(c.hasSessionClient()).toBe(f.enableSession);
        expect(session.setProvider).toHaveBeenCalledWith(provider);
        expect(c.hasToolExecutor()).toBe(true);
      }),
      { numRuns: 32 },
    );
  });

  it("initialize_all reports the enabled clients only", () => {
    fc.assert(
      fc.property(flags, (f) => {
        const { c } = spiedContainer(new ContainerConfig({ ...f, autoInitialize: true }));
        const results = c.initializeAll();
        const expected: Record<string, boolean> = { llm: true };
        if (f.enableMemory) expected.memory = true;
        if (f.enableSession) expected.session = true;
        if (f.enableLangfuse) expected.langfuse = true;
        expect(results).toEqual(expected);
      }),
      { numRuns: 16 },
    );
  });

  it("reset() clears every client and replaces the background registry", () => {
    const c = new Container(new ContainerConfig({ autoInitialize: false }));
    const before = c.backgroundTasks;
    c.setLlmClient({} as never);
    c.setMemoryClient({ isEnabled: true } as never);
    c.setSystemOneClassifier({} as never);
    c.reset();
    expect(c.backgroundTasks).not.toBe(before);
    expect(c.hasLlmClient()).toBe(false);
    expect(c.hasMemoryClient()).toBe(false);
    expect(c.hasSystemOneClassifier()).toBe(false);
  });
});

describe("Container.shutdown", () => {
  afterEach(() => vi.useRealTimers());

  function wired(shared: boolean) {
    overrideSettings({ sharedServicesEnabled: shared });
    const calls: string[] = [];
    const rec = (name: string) => vi.fn(async () => void calls.push(name));
    const c = new Container(
      new ContainerConfig({ enableMemory: true, enableSession: true, enableLangfuse: true }),
    );
    c.setLangfuseClient({ flush: rec("langfuse.flush"), shutdown: rec("langfuse.shutdown") });
    c.setTracingManager({ shutdown: rec("tracing.shutdown") } as never);
    c.setMemoryClient({ isEnabled: true, close: rec("memory.close") } as never);
    c.setSessionClient({ provider: { close: rec("provider.close") } } as never);
    c.setLlmClient({ cleanup: rec("llm.cleanup") } as never);
    return { c, calls };
  }

  it("closes in order and skips shared services", async () => {
    for (const shared of [false, true]) {
      const { c, calls } = wired(shared);
      await c.shutdown();
      expect(calls).toEqual(
        shared
          ? ["memory.close", "llm.cleanup"]
          : [
              "langfuse.flush",
              "langfuse.shutdown",
              "tracing.shutdown",
              "memory.close",
              "provider.close",
              "llm.cleanup",
            ],
      );
      expect(c.hasLlmClient()).toBe(false);
    }
  });

  it("times out each close after 5 s and force-releases the reference", async () => {
    vi.useFakeTimers();
    overrideSettings({ sharedServicesEnabled: false });
    const logs = captureLogs({ logger: "continuum.core.container" });
    const never = () => new Promise<void>(() => {});
    const c = new Container(new ContainerConfig({ enableMemory: true, enableSession: true }));
    c.setMemoryClient({ isEnabled: true, close: never } as never);
    c.setSessionClient({ provider: { close: never } } as never);
    c.setLlmClient({ cleanup: never } as never);
    const seen: Record<string, unknown> = {};
    vi.spyOn(c, "reset").mockImplementation(() => {
      seen.memory = c._memoryClient;
      seen.llm = c._llmClient;
    });
    const done = c.shutdown();
    await vi.advanceTimersByTimeAsync(15_000);
    await done;
    expect(seen).toEqual({ memory: null, llm: null });
    const text = logs.text();
    for (const m of [
      "Memory client close timed out after 5s — force-releasing reference",
      "Session provider close timed out after 5s — force-releasing reference",
      "LLM client cleanup timed out after 5s — force-releasing reference",
      "Container shutdown complete",
    ]) {
      expect(text).toContain(m);
    }
  });

  it("disposes through Symbol.asyncDispose", async () => {
    const c = new Container(new ContainerConfig({ autoInitialize: false }));
    const spy = vi.spyOn(c, "shutdown");
    await c[Symbol.asyncDispose]();
    expect(spy).toHaveBeenCalledOnce();
  });
});

describe("System One classifier", () => {
  useCleanSystemOneState();

  it("is never cached as null: a backend set after first access takes effect", () => {
    const built = { name: "fake-s1", model: "m", capabilities: {}, classify: vi.fn() };
    registerBackend("fake-s1", () => built as never);
    const c = new Container();
    expect(c.systemOneClassifier).toBeNull();
    expect(c.hasSystemOneClassifier()).toBe(false);
    overrideSettings({ systemOneBackend: "fake-s1:m" });
    expect(c.systemOneClassifier).toBe(built);
    expect(c.hasSystemOneClassifier()).toBe(true);
  });
});

describe("global container", () => {
  const fresh = useFreshContainer();

  it("is the container the core locator returns, and reset replaces it", () => {
    expect(locateContainer()).toBe(fresh.current);
    expect(getContainer()).toBe(fresh.current);
    resetContainer();
    expect(locateContainer()).not.toBe(fresh.current);
    expect(locateContainer()).toBe(getContainer());
  });

  it("reset_container also resets the global memory and session clients", () => {
    const sessionCfg = new SessionConfig({ enabled: false, require_principal: false });
    const memoryCfg = new MemoryConfig({ enabled: false });
    initializeGlobalSessionClient(sessionCfg);
    initializeGlobalMemory(memoryCfg);
    const before = [getGlobalSessionClient(), getGlobalMemoryClient()];
    resetContainer();
    initializeGlobalSessionClient(sessionCfg);
    initializeGlobalMemory(memoryCfg);
    expect(getGlobalSessionClient()).not.toBe(before[0]);
    expect(getGlobalMemoryClient()).not.toBe(before[1]);
  });
});
