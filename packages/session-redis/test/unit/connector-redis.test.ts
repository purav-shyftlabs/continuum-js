// Ported from tests/unit/test_connector_redis.py @ continuum 2.1.0 (fa2f7de)
//
// The session-provider classes of the connector suite: aping() records why it failed
// (lastProbeError) without ever throwing, and the provider's client is the one RedisConnector
// built. Failure messages are generated. The connector classes are ported in @shyftlabs/continuum-connectors.
import { ensureIoredisLoaded, RedisConnector } from "@shyftlabs/continuum-connectors/redis";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type RedisLike, RedisSessionProvider } from "../../src/index.js";
import { config } from "./helpers.js";

// A strong (non-placeholder) password so buildClient() passes the fail-closed credential guard.
const PW = "ut-strong-redis-pw-0123456789";

// Python builds the client synchronously; ioredis is an optional peer loaded asynchronously.
beforeAll(async () => {
  await ensureIoredisLoaded();
});

const provider = (): RedisSessionProvider =>
  new RedisSessionProvider(config({ redis_port: 6380, redis_password: PW }));
const pinging = (ping: () => Promise<unknown>): RedisLike => ({ ping }) as unknown as RedisLike;
const errorName = fc.constantFrom("ValueError", "ConnectionError", "AuthenticationError", "Error");

describe("TestProviderProbeReason", () => {
  it("test_success_clears_reason", async () => {
    const p = provider();
    p._redis = pinging(vi.fn().mockResolvedValue(true));
    expect(await p.aping()).toBe(true);
    expect(p.lastProbeError).toBeNull();
  });

  it("test_failure_records_reason", async () => {
    await fc.assert(
      fc.asyncProperty(errorName, fc.string({ minLength: 1 }), async (name, text) => {
        const p = provider();
        p._redis = pinging(vi.fn().mockRejectedValue(Object.assign(new Error(text), { name })));
        expect(await p.aping()).toBe(false); // never throws
        expect(p.lastProbeError).toBe(`${name}: ${text}`);
      }),
      { numRuns: 30 },
    );
  });

  it("test_prior_error_cleared_on_later_success", async () => {
    const p = provider();
    p._redis = pinging(vi.fn().mockRejectedValue(new Error("boom")));
    await p.aping();
    expect(p.lastProbeError).not.toBeNull();
    p._redis = pinging(vi.fn().mockResolvedValue(true));
    await p.aping();
    expect(p.lastProbeError).toBeNull();
  });

  it("test_none_client_sets_reason", async () => {
    const p = provider();
    p._redis = null;
    expect(await p.aping()).toBe(false);
    expect(p.lastProbeError).not.toBeNull();
  });
});

describe("TestProviderUsesConnector", () => {
  it("test_redis_session_provider_sources_client_from_connector", () => {
    const p = provider();
    expect(p.isInitialized).toBe(true);
    expect(p._connector).toBeInstanceOf(RedisConnector);
    // The provider's live client is the one the connector built.
    expect((p._redis as unknown as { client: unknown }).client).toBe(p._connector.buildClient());
    p._connector.buildClient().disconnect();
  });
});
