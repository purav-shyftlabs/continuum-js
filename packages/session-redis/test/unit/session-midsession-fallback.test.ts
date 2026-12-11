// Ported from tests/unit/test_session_midsession_fallback.py @ continuum 2.1.0 (fa2f7de)
//
// Redis fails AFTER the session resolved to it: the client degrades to in-memory on the
// connection error (one warning, retry on memory, later ops served from memory) instead of an
// error per request. Logical errors (SessionNotFoundError) never degrade.
import { ensureIoredisLoaded } from "@shyftlabs/continuum-connectors/redis";
import { getLogger, PyDateTime } from "@shyftlabs/continuum-core";
import {
  type BaseSessionProvider,
  bindPrincipal,
  MemorySessionProvider,
  SessionClient,
  SessionConnectionError,
  SessionMetadata,
  SessionNotFoundError,
} from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RedisSessionProvider } from "../../src/index.js";
import {
  redisConfig,
  spyClientLogger,
  spyReportError,
  stubPing,
} from "./session-client-helpers.js";

const user = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const degradeConfig = () => redisConfig({ fallback_mode: "degrade" });

describe("TestMidSessionDegrade", () => {
  it("test_degrades_to_memory_warns_once_no_per_request_errors", async () => {
    await fc.assert(
      fc.asyncProperty(user, fc.integer({ min: 1, max: 6 }), async (u, n) => {
        stubPing(true);
        vi.spyOn(RedisSessionProvider.prototype, "getOrCreateSession").mockRejectedValue(
          new SessionConnectionError("Timeout reading from localhost:6380"),
        );
        const log = spyClientLogger();
        const err = spyReportError();
        const sc = new SessionClient({ sessionConfig: degradeConfig(), autoInitialize: false });
        const results: string[] = [];
        for (let i = 0; i < n; i++) results.push(await sc.getOrCreateSession(null, u));
        expect(results.every(Boolean)).toBe(true);
        expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
        expect(log.warning).toHaveBeenCalledOnce();
        expect(log.error).not.toHaveBeenCalled();
        expect(err).not.toHaveBeenCalled();
        vi.restoreAllMocks();
      }),
      { numRuns: 5 },
    );
  });

  it("test_roundtrip_works_after_degrade", async () => {
    stubPing(true);
    vi.spyOn(RedisSessionProvider.prototype, "getOrCreateSession").mockRejectedValue(
      new SessionConnectionError("down"),
    );
    spyReportError();
    const sc = new SessionClient({ sessionConfig: degradeConfig(), autoInitialize: false });
    const history = await bindPrincipal("shopper-2", async () => {
      const sid = await sc.getOrCreateSession(null, "shopper-2");
      await sc.addMessage(sid, { role: "user", content: "hello" });
      return sc.getConversationHistory(sid);
    });
    expect(history.map((m) => m.content)).toEqual(["hello"]);
    expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
  });
});

describe("TestLogicalErrorsDoNotDegrade", () => {
  it("test_session_not_found_propagates_without_degrade", async () => {
    stubPing(true);
    vi.spyOn(RedisSessionProvider.prototype, "getMessages").mockRejectedValue(
      new SessionNotFoundError("no such session", { sessionId: "x" }),
    );
    // The ownership gate reads metadata first; give it a real answer so it does not refuse first.
    const now = PyDateTime.now();
    vi.spyOn(RedisSessionProvider.prototype, "getSessionMetadata").mockResolvedValue(
      new SessionMetadata({
        sessionId: "x",
        userId: "shopper-3",
        createdAt: now,
        lastAccessedAt: now,
      }),
    );
    spyReportError();
    const sc = new SessionClient({ sessionConfig: degradeConfig(), autoInitialize: false });
    await expect(bindPrincipal("shopper-3", () => sc.getConversationHistory("x"))).rejects.toThrow(
      SessionNotFoundError,
    );
    expect(sc._provider).toBeInstanceOf(RedisSessionProvider);
  });
});

describe("TestMemoryWriteSkipsOnSessionStoreDown", () => {
  it("test_session_store_down_skips_quietly", async () => {
    const provider = {
      getSessionMetadata: vi.fn(async () => {
        throw new SessionConnectionError("Timeout reading from localhost:6380");
      }),
      isInitialized: true,
    } as unknown as BaseSessionProvider;
    const log = spyClientLogger();
    const err = spyReportError();
    // Injected provider: never degrades, so the error reaches the memory write as in fail mode.
    const sc = new SessionClient({
      sessionConfig: degradeConfig(),
      provider,
      autoInitialize: false,
    });
    await sc._storeInMemory({
      sessionId: "s1",
      message: { role: "user", content: "hi" },
      agentId: null,
      metadata: null,
      extractionPrompt: null,
      preStoreFilter: null,
      onStored: null,
    });
    expect(log.error).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    expect(log.warning).toHaveBeenCalledOnce();
    expect(String(log.warning.mock.calls[0]).toLowerCase()).toContain("session store");
  });
});

describe("TestRealProviderDegradeIsQuiet", () => {
  it("test_real_redis_failure_degrades_quietly", async () => {
    await ensureIoredisLoaded();
    // The probe "passes", but real ops hit a closed port inside the real provider.
    stubPing(true);
    const report = spyReportError();
    const watched = ["continuum.session.providers.redis", "continuum.session.client"].map((n) =>
      vi.spyOn(getLogger(n), "error"),
    );
    const sc = new SessionClient({
      sessionConfig: redisConfig({
        redis_host: "127.0.0.1",
        redis_port: 6399,
        fallback_mode: "degrade",
      }),
      autoInitialize: false,
    });
    const sids: string[] = [];
    for (let i = 0; i < 3; i++) sids.push(await sc.getOrCreateSession(null, "a"));
    expect(sids.every(Boolean)).toBe(true);
    expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
    expect(sc.persistenceDegraded).toBe(true);
    for (const spy of watched) expect(spy).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });
});
