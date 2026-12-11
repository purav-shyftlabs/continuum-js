// TS-only: spec 04 §3.1 item 14 health-report key order per connector, the camelCase mem0 JS block
// (spec 04 §4) and the ioredis TLS options, over generated configs.
import { ObservabilityConfig } from "@shyftlabs/continuum-observability";
import { SessionConfig } from "@shyftlabs/continuum-session";
import { TemporalConfig } from "@shyftlabs/continuum-temporal";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BaseConnector } from "../../src/base.js";
import { LangfuseConnector } from "../../src/langfuse.js";
import { buildRedisOptions, RedisConnector } from "../../src/redis.js";
import {
  healthCheckAll,
  listConnectors,
  registerConnector,
  unregisterConnector,
} from "../../src/registry.js";
import { TemporalConnector } from "../../src/temporal.js";
import { VectorStoreConnector, type VectorStoreSettings } from "../../src/vector-store.js";

const COMMON = ["status", "name", "enabled", "configured", "mode"];
const secret = fc.option(fc.stringMatching(/^[A-Za-z0-9]{0,20}$/), { nil: null });
const host = fc.constantFrom("localhost", "redis", "10.0.0.5", "my.host.example", "");

const vectorSettings: fc.Arbitrary<VectorStoreSettings> = fc.record({
  enabled: fc.constant(true),
  vector_store_provider: fc.constantFrom("milvus", "qdrant"),
  qdrant_host: host,
  qdrant_port: fc.nat(65535),
  qdrant_api_key: secret,
  qdrant_collection: fc.stringMatching(/^[a-z]{1,8}$/),
  milvus_host: host,
  milvus_port: fc.nat(65535),
  milvus_uri: fc.option(fc.webUrl(), { nil: null }),
  milvus_token: secret,
  milvus_collection: fc.stringMatching(/^[a-z]{1,8}$/),
  embedding_dims: fc.integer({ min: 1, max: 4096 }),
});

afterEach(() => {
  for (const n of listConnectors()) unregisterConnector(n);
});

describe("health report", () => {
  it("keeps Python's key order for every built-in connector", async () => {
    const cases: [fc.Arbitrary<BaseConnector<unknown>>, (c: BaseConnector<unknown>) => string[]][] =
      [
        [
          fc
            .record({ redis_host: host, redis_password: secret, redis_ssl: fc.boolean() })
            .map((f) => new RedisConnector(new SessionConfig({ enabled: true, ...f }))),
          () => ["host", "port", "db", "ssl", "password"],
        ],
        [
          fc
            .record({ host, tls: fc.boolean(), api_key: secret })
            .map((f) => new TemporalConnector(new TemporalConfig({ enabled: true, ...f }))),
          () => ["host", "namespace", "tls", "api_key"],
        ],
        [
          fc
            .record({ public_key: secret, secret_key: secret })
            .map((f) => new LangfuseConnector(new ObservabilityConfig({ enabled: true, ...f }))),
          () => ["host", "public_key", "secret_key"],
        ],
        [
          vectorSettings.map((s) => new VectorStoreConnector(s)),
          (c) =>
            (c as VectorStoreConnector).provider === "milvus"
              ? ["provider", "uri", "host", "port", "collection", "token"]
              : ["provider", "host", "port", "collection", "api_key"],
        ],
      ];
    for (const [arb, keys] of cases) {
      await fc.assert(
        fc.asyncProperty(arb, fc.boolean(), async (c, ok) => {
          vi.spyOn(c, "aping").mockResolvedValue(ok);
          registerConnector("x", c, { replace: true });
          const report = (await healthCheckAll()).x ?? {};
          expect(Object.keys(report)).toEqual([...COMMON, ...keys(c)]);
          expect(report.status).toBe(ok ? "healthy" : "unhealthy");
        }),
        { numRuns: 15 },
      );
    }
  });
});

describe("toMem0JsBlock", () => {
  it("is toMem0Block with camelCase keys in the same order", () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "1");
    const camel = (k: string) => k.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
    fc.assert(
      fc.property(vectorSettings, (s) => {
        const c = new VectorStoreConnector(s);
        const py = c.toMem0Block();
        const js = c.toMem0JsBlock();
        expect(js.provider).toBe(py.provider);
        expect(Object.entries(js.config)).toEqual(
          Object.entries(py.config).map(([k, v]) => [camel(k), v]),
        );
      }),
      { numRuns: 50 },
    );
  });
});

describe("buildRedisOptions", () => {
  it("adds TLS only with redis_ssl and turns verification off only for 'none'", () => {
    const reqs = fc.constantFrom(null, "none", "optional", "required");
    fc.assert(
      fc.property(fc.boolean(), reqs, host, secret, (ssl, certReqs, h, pwd) => {
        const options = buildRedisOptions({
          enabled: true,
          redis_host: h,
          redis_port: 6379,
          redis_password: pwd,
          redis_db: 0,
          redis_ssl: ssl,
          redis_ssl_cert_reqs: certReqs,
          redis_ssl_ca_certs: null,
        });
        expect(options.lazyConnect).toBe(true);
        expect(options.password).toBe(pwd ?? undefined);
        if (!ssl) expect(options.tls).toBeUndefined();
        else expect(options.tls).toEqual(certReqs === "none" ? { rejectUnauthorized: false } : {});
      }),
      { numRuns: 50 },
    );
  });
});
