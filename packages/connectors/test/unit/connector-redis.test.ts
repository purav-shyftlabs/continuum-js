// Ported from tests/unit/test_connector_redis.py @ continuum 2.1.0 (fa2f7de)
// redis-py pool kwargs are rewritten as ioredis constructor options (spec 04 §5); the real ioredis
// client is built with lazyConnect, so no socket is opened. TestProviderProbeReason and
// TestProviderUsesConnector exercise RedisSessionProvider and port with 05-WP6.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InsecureConfigurationError } from "@shyftlabs/continuum-core";
import { SessionConfig, type SessionConfigInit } from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectionMode } from "../../src/base.js";
import { ensureIoredisLoaded, RedisConnector } from "../../src/redis.js";

// A strong (non-placeholder) password so buildClient() passes the fail-closed credential guard.
const PW = "ut-strong-redis-pw-0123456789";

const make = (init: SessionConfigInit): RedisConnector =>
  new RedisConnector(new SessionConfig(init));

const opened: RedisConnector[] = [];
const built = (init: SessionConfigInit) => {
  const c = make(init);
  opened.push(c);
  return c.buildClient();
};

beforeAll(async () => {
  expect(await ensureIoredisLoaded()).toBe(true);
});
afterEach(async () => {
  for (const c of opened.splice(0)) await c.aclose();
});

const remoteHost = fc.domain().filter((h) => !RedisConnector.LOCAL_HOSTS.has(h));

describe("TestModeInference", () => {
  it("test_localhost_is_local_docker", () => {
    for (const host of RedisConnector.LOCAL_HOSTS) {
      for (const redis_ssl of [false, true]) {
        expect(make({ enabled: true, redis_host: host, redis_ssl }).mode).toBe(
          ConnectionMode.LOCAL_DOCKER,
        );
      }
    }
  });

  it("test_ssl_is_cloud", () => {
    fc.assert(
      fc.property(remoteHost, (host) => {
        const c = make({ enabled: true, redis_host: host, redis_ssl: true, redis_password: PW });
        expect(c.mode).toBe(ConnectionMode.CLOUD);
      }),
      { numRuns: 30 },
    );
  });

  it("test_remote_without_ssl_is_custom", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.ipV4()), (host) => {
        const c = make({ enabled: true, redis_host: host, redis_ssl: false, redis_password: PW });
        expect(c.mode).toBe(ConnectionMode.CUSTOM);
      }),
      { numRuns: 30 },
    );
  });

  it("test_disabled_is_disabled", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.constant("localhost")), fc.boolean(), (host, ssl) => {
        const c = make({ enabled: false, redis_host: host, redis_ssl: ssl });
        expect(c.mode).toBe(ConnectionMode.DISABLED);
      }),
      { numRuns: 20 },
    );
  });
});

describe("TestConfiguredAndEnabled", () => {
  it("test_enabled_and_configured", () => {
    const c = make({ enabled: true, redis_host: "localhost" });
    expect(c.isEnabled).toBe(true);
    expect(c.isConfigured()).toBe(true);
  });

  it("test_unconfigured_when_host_empty", () => {
    const c = make({ enabled: true, redis_host: "" });
    expect(c.isConfigured()).toBe(false);
    expect(() => c.buildClient()).toThrow(
      expect.objectContaining({
        name: "RuntimeError",
        message: "Redis is not configured. Set SESSION_REDIS_HOST / SESSION_REDIS_PORT.",
      }),
    );
  });
});

describe("TestBuildClient", () => {
  it("test_build_client_does_not_connect_and_is_cached", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }),
        fc.integer({ min: 0, max: 15 }),
        (port, db) => {
          const c = make({
            enabled: true,
            redis_host: "localhost",
            redis_port: port,
            redis_db: db,
            redis_password: PW,
          });
          opened.push(c);
          const client = c.buildClient();
          expect(client.status).toBe("wait"); // lazyConnect: no socket yet
          expect(c.pool).toBe(client);
          expect(c.buildClient()).toBe(client);
          expect(client.options).toMatchObject({
            host: "localhost",
            port,
            db,
            password: PW,
            connectTimeout: 5000,
            commandTimeout: 5000,
            lazyConnect: true,
          });
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("TestApingIsQuiet", () => {
  it("test_aping_true_when_ping_ok", async () => {
    const c = make({ enabled: true, redis_host: "localhost" });
    const fake = { ping: vi.fn(async () => "PONG") };
    vi.spyOn(c, "connect").mockResolvedValue(fake as never);
    expect(await c.aping()).toBe(true);
    expect(fake.ping).toHaveBeenCalledOnce();
  });

  it("test_aping_false_when_unreachable", async () => {
    const c = make({ enabled: true, redis_host: "localhost" });
    vi.spyOn(c, "connect").mockRejectedValue(new Error("down"));
    expect(await c.aping()).toBe(false); // never throws
  });
});

describe("TestDescribeMasksSecrets", () => {
  it("test_password_is_masked", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{5,40}$/), (secret) => {
        const d = make({
          enabled: true,
          redis_host: "localhost",
          redis_password: secret,
        }).describe();
        expect(d.name).toBe("redis");
        expect(d.host).toBe("localhost");
        expect(d.password).toBe(`****${secret.slice(-4)}`);
        expect(JSON.stringify(d)).not.toContain(secret);
      }),
      { numRuns: 50 },
    );
  });
});

describe("TestTlsConnection", () => {
  const tlsInit = {
    enabled: true,
    redis_host: "my.redis.cloud",
    redis_ssl: true,
    redis_password: PW,
  };

  it("test_tls_uses_ssl_connection_class", () => {
    // SSLConnection -> an ioredis `tls` options object.
    expect(built(tlsInit).options.tls).toEqual({});
  });

  it("test_tls_connection_object_builds_without_typeerror", () => {
    const options = built(tlsInit).options as unknown as Record<string, unknown>;
    expect(typeof options.tls).toBe("object");
    // No stray `ssl` option leaked in.
    expect(options).not.toHaveProperty("ssl");
  });

  it("test_non_tls_path_untouched", () => {
    const options = built({ ...tlsInit, redis_host: "10.0.0.5", redis_ssl: false }).options;
    expect(options.tls).toBeUndefined();
    expect(options).not.toHaveProperty("ssl");
  });

  it("test_cert_kwargs_omitted_when_unset", () => {
    // Unset keeps verification on (Node's default rejectUnauthorized: true) and the system CAs.
    const tls = built(tlsInit).options.tls ?? {};
    expect(tls).not.toHaveProperty("rejectUnauthorized");
    expect(tls).not.toHaveProperty("ca");
  });

  it("test_cert_kwargs_passed_through_when_set", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), (pem) => {
        const ca = join(mkdtempSync(join(tmpdir(), "redis-ca-")), "my-ca.pem");
        writeFileSync(ca, pem);
        const tls = built({ ...tlsInit, redis_ssl_cert_reqs: "none", redis_ssl_ca_certs: ca })
          .options.tls;
        expect(tls?.rejectUnauthorized).toBe(false);
        expect(Buffer.from(tls?.ca as Buffer)).toEqual(Buffer.from(pem));
      }),
      { numRuns: 5 },
    );
  });
});

describe("TestFailClosedCredential", () => {
  it("test_weak_password_refuses_build", () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "");
    for (const weak of ["myredissecret", "SDK123456789", "x-changeme-x", "  ", "# note"]) {
      const c = make({ enabled: true, redis_host: "localhost", redis_password: weak });
      expect(() => c.buildClient()).toThrow(InsecureConfigurationError);
      expect(() => c.buildClient()).toThrow(/SESSION_REDIS_PASSWORD/);
    }
  });

  it("test_blank_password_refuses_build", () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "");
    for (const blank of ["", null]) {
      const c = make({ enabled: true, redis_host: "localhost", redis_password: blank });
      expect(() => c.buildClient()).toThrow(InsecureConfigurationError);
    }
  });

  it("test_escape_hatch_allows_weak", () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "1");
    const c = make({ enabled: true, redis_host: "localhost", redis_password: null });
    opened.push(c);
    expect(c.buildClient()).not.toBeNull();
  });
});
