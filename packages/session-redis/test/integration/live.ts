// Live Redis for the integration suites (Python: real Redis on 6380, password sdk123456789).
// SESSION_REDIS_HOST / SESSION_REDIS_PORT / SESSION_REDIS_PASSWORD point them elsewhere; a test
// skips when that Redis does not answer. Clients are disconnected when the test finishes, since
// close() keeps a shared-service connection open (SHARED_SERVICES_ENABLED).
import { ensureIoredisLoaded } from "@shyftlabs/continuum-connectors/redis";
import { SessionConfig, type SessionConfigInit } from "@shyftlabs/continuum-session";
import { onTestFinished } from "vitest";
import { RedisSessionProvider } from "../../src/index.js";

const env = (k: string, d: string): string => process.env[k] || d;

export const LIVE: { host: string; port: number; password: string } = {
  host: env("SESSION_REDIS_HOST", "localhost"),
  port: Number(env("SESSION_REDIS_PORT", "6380")),
  password: env("SESSION_REDIS_PASSWORD", "sdk123456789"),
};

/** Python's `_make_config`: the test Redis plus the adversarial suite's defaults. */
export function makeConfig(overrides: SessionConfigInit = {}): SessionConfig {
  return new SessionConfig({
    enabled: true,
    redis_host: LIVE.host,
    redis_port: LIVE.port,
    redis_password: LIVE.password,
    ttl_seconds: 300,
    max_messages: 100,
    key_prefix: "orchestrator:session",
    message_limit_strategy: "sliding_window",
    sliding_window_trim_count: 10,
    ...overrides,
  });
}

/** A provider whose client is disconnected after the current test. */
export async function provider(config: SessionConfig): Promise<RedisSessionProvider> {
  await ensureIoredisLoaded();
  const p = new RedisSessionProvider(config, { autoInitialize: false });
  onTestFinished(() =>
    (p._redis as { client?: { disconnect(): void } } | null)?.client?.disconnect(),
  );
  return p;
}

/** Python's `_make_provider`: initialized against the live Redis, or the test is skipped. */
export async function liveProvider(
  ctx: { skip(note?: string): never },
  overrides: SessionConfigInit = {},
): Promise<RedisSessionProvider> {
  const p = await provider(makeConfig(overrides));
  if (!p.initialize() || !(await p.aping())) {
    ctx.skip(`Redis not available on ${LIVE.host}:${LIVE.port}`);
  }
  return p;
}
