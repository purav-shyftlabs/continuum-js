// Ported from tests/integration/test_redis_session_tls.py @ continuum 2.1.0 (fa2f7de)
//
// The TLS Redis session path: a create -> add -> read cycle over TLS, verified against a test CA,
// and the live client really negotiates TLS. Needs a TLS Redis and its CA certificate:
// SESSION_REDIS_TLS_CA (path to ca.crt; Python: tests/integration/redis_tls/certs/ca.crt) and
// SESSION_REDIS_TLS_PORT (default 6381). Skips cleanly when either is absent.
import { existsSync } from "node:fs";
import { TLSSocket } from "node:tls";
import { test as it } from "@shyftlabs/continuum-test-utils";
import type { Redis } from "ioredis";
import { describe, expect } from "vitest";
import type { RedisSessionProvider } from "../../src/index.js";
import { LIVE, makeConfig, provider } from "./live.js";

const CA_CERT = process.env.SESSION_REDIS_TLS_CA ?? "";
const TLS_PORT = Number(process.env.SESSION_REDIS_TLS_PORT || "6381");

async function tlsProvider(skip: (note?: string) => never): Promise<RedisSessionProvider> {
  if (!CA_CERT || !existsSync(CA_CERT)) {
    skip("TLS certs missing: set SESSION_REDIS_TLS_CA to the test CA and start a TLS Redis.");
  }
  // Verify against the local test CA (the default verifying cert_reqs is kept).
  const p = await provider(
    makeConfig({
      redis_port: TLS_PORT,
      redis_ssl: true,
      redis_ssl_ca_certs: CA_CERT,
      ttl_seconds: 300,
      max_messages: 100,
    }),
  );
  if (!(await p.aping())) skip(`TLS Redis not reachable on ${LIVE.host}:${TLS_PORT}`);
  return p;
}

describe("TestRedisSessionTLS", () => {
  it("test_tls_round_trip_persists", async ({ skip, testId }) => {
    const p = await tlsProvider(skip);
    const sid = await p.getOrCreateSession(`tls-sess-${testId}`, "tls-user");
    await p.addMessage(sid, { role: "user", content: "over TLS" });
    expect((await p.getMessages(sid)).map((m) => m.content)).toEqual(["over TLS"]);
    await p.deleteSession(sid);
  });

  it("test_pool_uses_ssl_connection", async ({ skip }) => {
    const p = await tlsProvider(skip);
    // The live socket must be TLS, not silently plaintext.
    const client = (p._redis as unknown as { client: Redis }).client;
    expect((client as unknown as { stream: unknown }).stream).toBeInstanceOf(TLSSocket);
  });
});
