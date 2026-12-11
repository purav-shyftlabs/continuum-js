// Ported from tests/unit/test_session_fallback_mode.py @ continuum 2.1.0 (fa2f7de)
//
// SESSION_FALLBACK_MODE: "degrade" (default) keeps the in-memory fallback, "fail" raises instead.
// persistenceDegraded is set only when the client actually fell back from Redis.
import { InsecureConfigurationError, SETTINGS_FIELDS, settings } from "@shyftlabs/continuum-core";
import {
  MemorySessionProvider,
  SessionClient,
  SessionConfig,
  SessionConnectionError,
} from "@shyftlabs/continuum-session";
import { describe, expect, it, vi } from "vitest";
import { RedisSessionProvider } from "../../src/index.js";
import { redisConfig, stubPing } from "./session-client-helpers.js";

describe("TestDegradeMode", () => {
  it("test_unreachable_degrades_and_sets_flag", async () => {
    stubPing(false);
    const sc = new SessionClient({
      sessionConfig: redisConfig({ fallback_mode: "degrade" }),
      autoInitialize: false,
    });
    expect(await sc.getOrCreateSession(null, "a")).toBeTruthy();
    expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
    expect(sc.persistenceDegraded).toBe(true);
  });

  it("test_weak_secret_refuses_even_in_degrade_mode", async () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", undefined);
    const sc = new SessionClient({
      sessionConfig: redisConfig({ redis_password: "myredissecret", fallback_mode: "degrade" }),
      autoInitialize: false,
    });
    await expect(sc.getOrCreateSession(null, "a")).rejects.toThrow(InsecureConfigurationError);
    expect(sc.persistenceDegraded).toBe(false);
  });

  it("test_escape_hatch_allows_degrade_with_weak_secret", async () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "1");
    stubPing(false);
    const sc = new SessionClient({
      sessionConfig: redisConfig({ redis_password: "myredissecret", fallback_mode: "degrade" }),
      autoInitialize: false,
    });
    await sc.getOrCreateSession(null, "a");
    expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
    expect(sc.persistenceDegraded).toBe(true);
  });

  it("test_explicit_memory_is_not_marked_degraded", async () => {
    const sc = new SessionClient({
      sessionConfig: new SessionConfig({ enabled: true, provider: "memory" }),
      autoInitialize: false,
    });
    await sc.getOrCreateSession(null, "a");
    expect(sc._provider).toBeInstanceOf(MemorySessionProvider);
    expect(sc.persistenceDegraded).toBe(false);
  });
});

describe("TestFailMode", () => {
  it("test_unreachable_raises_instead_of_degrading", async () => {
    stubPing(false);
    const sc = new SessionClient({
      sessionConfig: redisConfig({ fallback_mode: "fail" }),
      autoInitialize: false,
    });
    await expect(sc.getOrCreateSession(null, "a")).rejects.toThrow(SessionConnectionError);
    expect(sc.persistenceDegraded).toBe(false);
  });

  it("test_unconfigured_raises", async () => {
    const sc = new SessionClient({
      sessionConfig: new SessionConfig({ enabled: true, redis_host: "", fallback_mode: "fail" }),
      autoInitialize: false,
    });
    await expect(sc.getOrCreateSession(null, "a")).rejects.toThrow(SessionConnectionError);
  });

  it("test_midsession_failure_raises_not_degrades", async () => {
    stubPing(true);
    vi.spyOn(RedisSessionProvider.prototype, "getOrCreateSession").mockRejectedValue(
      new SessionConnectionError("timeout"),
    );
    const sc = new SessionClient({
      sessionConfig: redisConfig({ fallback_mode: "fail" }),
      autoInitialize: false,
    });
    await expect(sc.getOrCreateSession(null, "a")).rejects.toThrow(SessionConnectionError);
    expect(sc._provider).not.toBeInstanceOf(MemorySessionProvider);
    expect(sc.persistenceDegraded).toBe(false);
  });
});

describe("TestDefaultMode", () => {
  it("test_fallback_mode_defaults_from_settings", () => {
    expect(new SessionConfig({ enabled: true }).fallback_mode).toBe(settings.sessionFallbackMode);
  });

  it("test_settings_default_is_degrade", () => {
    expect(SETTINGS_FIELDS.session_fallback_mode[1]).toBe("degrade");
  });
});
