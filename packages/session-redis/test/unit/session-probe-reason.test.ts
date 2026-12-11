// Ported from tests/unit/test_session_probe_reason.py @ continuum 2.1.0 (fa2f7de)
//
// When the Redis probe fails, the SessionClient reports the cause the provider recorded in
// lastProbeError (auth, TLS, config), not a blanket "Redis is unreachable". Reasons are generated.
import { SessionClient, SessionConnectionError } from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RedisSessionProvider } from "../../src/index.js";
import { redisConfig, stubPing } from "./session-client-helpers.js";

function patchProvider(reachable: boolean, reason: string | null) {
  stubPing(reachable);
  vi.spyOn(RedisSessionProvider.prototype, "lastProbeError", "get").mockReturnValue(reason);
}

describe("TestFallbackMessageReportsCause", () => {
  it("test_captured_reason_appears_in_fail_message", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("AuthenticationError", "ConnectionError", "TimeoutError"),
        fc.stringMatching(/^[A-Z]{4,10} [a-z ]{0,20}$/),
        async (kind, detail) => {
          patchProvider(false, `${kind}: ${detail}`);
          const client = new SessionClient({
            sessionConfig: redisConfig({ fallback_mode: "fail" }),
            autoInitialize: false,
          });
          const err = await client.getOrCreateSession(null, "alice").catch((e) => e);
          expect(err).toBeInstanceOf(SessionConnectionError);
          expect(err.message).toContain(`Redis probe failed: ${kind}: ${detail}`);
          expect(err.message.toLowerCase()).not.toContain("unreachable");
          vi.restoreAllMocks();
        },
      ),
      { numRuns: 15 },
    );
  });

  it("test_missing_reason_falls_back_to_generic", async () => {
    patchProvider(false, null);
    const client = new SessionClient({
      sessionConfig: redisConfig({ fallback_mode: "fail" }),
      autoInitialize: false,
    });
    await expect(client.getOrCreateSession(null, "alice")).rejects.toThrow(
      "Session persistence unavailable and SESSION_FALLBACK_MODE=fail: Redis is unreachable",
    );
  });

  it("test_reachable_returns_redis_provider", async () => {
    patchProvider(true, null);
    vi.spyOn(RedisSessionProvider.prototype, "getOrCreateSession").mockResolvedValue("sess-1");
    const client = new SessionClient({ sessionConfig: redisConfig(), autoInitialize: false });
    expect(await client.getOrCreateSession(null, "alice")).toBe("sess-1");
    expect(client._provider).toBeInstanceOf(RedisSessionProvider);
  });
});
