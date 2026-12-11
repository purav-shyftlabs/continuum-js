// TS-only: the frozen SessionClientLike / MemoryClientLike contract, the barrel's public names, the
// global client, and the memoised (once, retry-on-failure) provider resolution.
import { BackgroundTaskRegistry } from "@shyftlabs/continuum-core";
import type { MemoryClient } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import * as session from "../../src/index.js";
import {
  getGlobalSessionClient,
  initializeGlobalSessionClient,
  type MemoryClientLike,
  MemorySessionProvider,
  resetGlobalSession,
  SessionClient,
  type SessionClientLike,
  SessionConfig,
  SessionNotEnabledError,
} from "../../src/index.js";
import { fakeMemory, fakeProvider, msg } from "./client-helpers.js";

describe("contract", () => {
  it("MemoryClient satisfies MemoryClientLike and SessionClient satisfies SessionClientLike", () => {
    expectTypeOf<MemoryClient>().toExtend<MemoryClientLike>();
    expectTypeOf<SessionClient>().toExtend<SessionClientLike>();
  });

  it("exports every continuum.session.__all__ name (camelCase) plus resetGlobalSession", () => {
    const names = [
      "SessionClient",
      "getGlobalSessionClient",
      "initializeGlobalSessionClient",
      "resetGlobalSession",
      "BaseSessionProvider",
      "createProvider",
      "getProviderClass",
      "listProviders",
      "registerProvider",
      "SessionConfig",
      "Session",
      "SessionMetadata",
      "SessionMessage",
      "generateSessionId",
      "SessionError",
      "SessionConfigurationError",
      "SessionNotEnabledError",
      "SessionConnectionError",
      "SessionNotFoundError",
      "SessionNotCreatedError",
      "SessionMessageLimitError",
      "SessionOwnershipError",
      "bindPrincipal",
      "getPrincipal",
      "setPrincipal",
      "resetPrincipal",
      "evaluateOwnership",
      "OwnershipCheck",
      "computeSessionId",
      "legacySessionId",
    ];
    for (const n of names) expect(session, n).toHaveProperty(n);
  });
});

describe("globals", () => {
  it("initialize is idempotent and reports enabled; get auto-initializes; reset clears", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (first, second) => {
        resetGlobalSession();
        const cfg = (enabled: boolean) => new SessionConfig({ enabled, provider: "memory" });
        expect(initializeGlobalSessionClient(cfg(first))).toBe(first);
        expect(initializeGlobalSessionClient(cfg(second))).toBe(first);
        const client = getGlobalSessionClient();
        expect(client.isEnabled).toBe(first);
        expect(getGlobalSessionClient()).toBe(client);
        resetGlobalSession();
      }),
      { numRuns: 20 },
    );
  });
});

describe("provider resolution", () => {
  it("concurrent first calls resolve the provider exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 8 }), async (n) => {
        const sc = new SessionClient({
          sessionConfig: new SessionConfig({ enabled: true, provider: "memory" }),
        });
        const resolve = vi.spyOn(sc, "_resolveProvider");
        const ids = await Promise.all(Array.from({ length: n }, () => sc.getOrCreateSession()));
        expect(ids.every(Boolean)).toBe(true);
        expect(resolve).toHaveBeenCalledOnce();
        expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
      }),
      { numRuns: 10 },
    );
  });

  it("a failed resolution is retried on the next call", async () => {
    const sc = new SessionClient({
      sessionConfig: new SessionConfig({ enabled: true, provider: "memory" }),
    });
    const resolve = vi.spyOn(sc, "_resolveProvider").mockRejectedValueOnce(new Error("transient"));
    await expect(sc.getOrCreateSession()).rejects.toThrow("transient");
    expect(await sc.getOrCreateSession()).toBeTruthy();
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("the provider getter throws SessionNotEnabledError when sessions are disabled", () => {
    const sc = new SessionClient({ sessionConfig: new SessionConfig({ enabled: false }) });
    expect(() => sc.provider).toThrow(SessionNotEnabledError);
    expect(() => sc.provider).toThrow(
      "Session provider is not available. Check SESSION_ENABLED=true and provider configuration (SESSION_REDIS_HOST, SESSION_REDIS_PORT).",
    );
  });

  it("a background write whose spawn returns null runs inline", async () => {
    const registry = new BackgroundTaskRegistry("test");
    vi.spyOn(registry, "spawn").mockReturnValue(null);
    const mem = fakeMemory();
    const sc = new SessionClient({
      sessionConfig: new SessionConfig({
        enabled: true,
        memory_write_mode: "background",
        require_principal: false,
      }),
      memoryClient: mem,
      provider: fakeProvider(),
      backgroundTasks: registry,
    });
    await sc.addMessage("sess-1234abcd", msg());
    expect(mem.add).toHaveBeenCalledOnce();
    expect(registry.spawn).toHaveBeenCalledWith(expect.any(Function), {
      label: "mem-write:sess-123",
    });
  });
});
