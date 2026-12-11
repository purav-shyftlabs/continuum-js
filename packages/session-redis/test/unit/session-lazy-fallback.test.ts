// Ported from tests/unit/test_session_lazy_fallback.py @ continuum 2.1.0 (fa2f7de)
//
// Redis session persistence initializes lazily, stays silent when disabled, and degrades to the
// in-memory provider with a single warning (never a per-request error) when Redis is unconfigured
// or unreachable. No live Redis: the probe and ops are stubbed. Users and contents are generated.
import {
  type BaseSessionProvider,
  bindPrincipal,
  type ChatMessage,
  MemorySessionProvider,
  SessionClient,
  SessionConfig,
  SessionNotEnabledError,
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

const msg = (role: "user" | "assistant", content: string): ChatMessage => ({ role, content });
const user = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const runs = { numRuns: 15 };

describe("TestMemoryProviderRoundTrip", () => {
  it("test_create_add_get_clear_delete", async () => {
    await fc.assert(
      fc.asyncProperty(
        user,
        fc.array(fc.string(), { minLength: 1, maxLength: 5 }),
        async (u, texts) => {
          const provider = new MemorySessionProvider(new SessionConfig({ enabled: true }));
          const sid = await provider.getOrCreateSession(null, u);
          expect(sid).toBeTruthy();
          for (const t of texts) await provider.addMessage(sid, msg("user", t));
          expect((await provider.getMessages(sid)).map((m) => m.content)).toEqual(texts);
          expect((await provider.getSessionMetadata(sid))?.messageCount).toBe(texts.length);
          expect(await provider.clearSession(sid)).toBe(true);
          expect(await provider.getMessages(sid)).toEqual([]);
          expect(await provider.deleteSession(sid)).toBe(true);
          expect(await provider.getSessionMetadata(sid)).toBeNull();
        },
      ),
      runs,
    );
  });

  it("test_deterministic_session_id_from_user", async () => {
    await fc.assert(
      fc.asyncProperty(user, async (u) => {
        const provider = new MemorySessionProvider(new SessionConfig({ enabled: true }));
        expect(await provider.getOrCreateSession(null, u)).toBe(
          await provider.getOrCreateSession(null, u),
        );
      }),
      runs,
    );
  });

  it("test_is_initialized_when_enabled", () => {
    expect(new MemorySessionProvider(new SessionConfig({ enabled: true })).isInitialized).toBe(
      true,
    );
  });

  it("test_never_raises_connection_error", async () => {
    const provider = new MemorySessionProvider(new SessionConfig({ enabled: true }));
    const sid = await provider.getOrCreateSession(null, "carol");
    await provider.addMessage(sid, msg("user", "x"));
  });
});

describe("TestDisabledIsSilent", () => {
  it("test_ops_raise_not_enabled_and_emit_no_warning", async () => {
    const spy = spyClientLogger();
    const client = new SessionClient({
      sessionConfig: new SessionConfig({ enabled: false }),
      autoInitialize: false,
    });
    await expect(client.getOrCreateSession(null, "alice")).rejects.toThrow(SessionNotEnabledError);
    expect(spy.warning).not.toHaveBeenCalled();
    expect(spy.error).not.toHaveBeenCalled();
  });

  it("test_no_redis_provider_constructed_when_disabled", () => {
    // The provider constructor initializes the client; neither may run for a disabled client.
    const init = vi.spyOn(RedisSessionProvider.prototype, "initialize");
    const client = new SessionClient({
      sessionConfig: new SessionConfig({ enabled: false }),
      autoInitialize: true,
    });
    expect(client.isEnabled).toBe(false);
    expect(init).not.toHaveBeenCalled();
  });
});

describe("TestLazyInit", () => {
  it("test_construction_does_not_probe_or_build_redis", () => {
    const aping = stubPing(true);
    new SessionClient({ sessionConfig: redisConfig(), autoInitialize: true });
    expect(aping).not.toHaveBeenCalled();
  });

  it("test_probe_happens_on_first_operation", async () => {
    const aping = stubPing(true);
    vi.spyOn(RedisSessionProvider.prototype, "getOrCreateSession").mockResolvedValue("sess-1");
    const client = new SessionClient({ sessionConfig: redisConfig(), autoInitialize: false });
    expect(await client.getOrCreateSession(null, "alice")).toBe("sess-1");
    expect(aping).toHaveBeenCalledOnce();
  });
});

describe("TestUnconfiguredFallback", () => {
  it("test_falls_back_to_memory_with_single_warning", async () => {
    const spy = spyClientLogger();
    const err = spyReportError();
    const cfg = new SessionConfig({ enabled: true, redis_host: "", fallback_mode: "degrade" });
    const client = new SessionClient({ sessionConfig: cfg, autoInitialize: false });
    const history = await bindPrincipal("alice", async () => {
      const sid = await client.getOrCreateSession(null, "alice");
      await client.addMessage(sid, msg("user", "hi"));
      return client.getConversationHistory(sid);
    });
    expect(history.map((m) => m.content)).toEqual(["hi"]);
    expect(client._provider).toBeInstanceOf(MemorySessionProvider);
    expect(spy.warning).toHaveBeenCalledOnce();
    expect(String(spy.warning.mock.calls[0]).toLowerCase()).toContain("in-memory");
    expect(err).not.toHaveBeenCalled();
  });
});

describe("TestUnreachableFallback", () => {
  it("test_warns_once_then_serves_from_memory", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 12 }), async (n) => {
        const spy = spyClientLogger();
        const err = spyReportError();
        stubPing(false);
        const client = new SessionClient({
          sessionConfig: redisConfig({ fallback_mode: "degrade" }),
          autoInitialize: false,
        });
        const history = await bindPrincipal("alice", async () => {
          const sid = await client.getOrCreateSession(null, "alice");
          for (let i = 0; i < n; i++) await client.addMessage(sid, msg("user", `m${i}`));
          return client.getConversationHistory(sid);
        });
        expect(history).toHaveLength(n);
        expect(client._provider).toBeInstanceOf(MemorySessionProvider);
        expect(spy.warning).toHaveBeenCalledOnce();
        expect(err).not.toHaveBeenCalled();
        expect(spy.error).not.toHaveBeenCalled();
        vi.restoreAllMocks();
      }),
      { numRuns: 5 },
    );
  });
});

describe("TestHappyPathUnchanged", () => {
  it("test_injected_provider_used_without_probe_or_fallback", async () => {
    const aping = stubPing(true);
    const injected = {
      getOrCreateSession: vi.fn(async () => "sess-x"),
      isInitialized: true,
    } as unknown as BaseSessionProvider;
    const client = new SessionClient({
      sessionConfig: redisConfig(),
      provider: injected,
      autoInitialize: false,
    });
    expect(await client.getOrCreateSession(null, "alice")).toBe("sess-x");
    expect(injected.getOrCreateSession).toHaveBeenCalledOnce();
    expect(aping).not.toHaveBeenCalled();
    expect(client._provider).toBe(injected);
  });
});
