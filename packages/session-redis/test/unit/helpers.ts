// Test helpers: isolated ioredis-mock stores, providers bound to them, and an Upstash REST
// endpoint emulated over ioredis-mock (the real @upstash/redis client talks to it through fetch).
import { randomUUID } from "node:crypto";
import { SessionConfig, type SessionConfigInit } from "@shyftlabs/continuum-session";
import { Redis as UpstashRedis } from "@upstash/redis";
import type { Redis } from "ioredis";
import RedisMock from "ioredis-mock";
import { vi } from "vitest";
import { fromIoredis, RedisSessionProvider } from "../../src/index.js";
import { UpstashRedisSessionProvider } from "../../src/upstash.js";

export const SECRET = "d27d3f15bdd2236ac32c8333ddc38b0546f49a7db0276293b93ae4174d597641";

/** A fresh ioredis-mock store (instances on one host share data, so each gets its own host). */
export function newMock(): Redis {
  const mock = new RedisMock({ host: `mock-${randomUUID()}` }) as unknown as Redis & {
    data: { has(key: string): boolean };
  };
  // ioredis-mock answers RENAME of a missing key with OK (and clobbers the target); Redis (and
  // fakeredis) reply "ERR no such key", which the migration race relies on. Checked synchronously
  // so a concurrent RENAME cannot slip in between.
  const rename = mock.rename.bind(mock);
  mock.rename = ((source: string, destination: string) =>
    mock.data.has(source)
      ? rename(source, destination)
      : Promise.reject(new Error("ERR no such key"))) as Redis["rename"];
  return mock;
}

/** A config pointed at nothing real: the client is always injected. */
export function config(init: SessionConfigInit = {}): SessionConfig {
  return new SessionConfig({ enabled: true, redis_host: "localhost", ...init });
}

/** A RedisSessionProvider over `shared` (Python: `p._redis = shared; p._initialized = True`). */
export function redisProvider(shared: Redis, init: SessionConfigInit = {}): RedisSessionProvider {
  return new RedisSessionProvider(config(init), { client: fromIoredis(shared) });
}

const b64 = (v: unknown): unknown =>
  typeof v === "string"
    ? Buffer.from(v, "utf8").toString("base64")
    : Array.isArray(v)
      ? v.map(b64)
      : v;

/**
 * `fetch` answering the Upstash REST protocol (`POST /` one command, `/pipeline` and `/multi-exec`
 * a list) from the store registered for the request's host, honouring `Upstash-Encoding: base64`
 * as the real service does.
 */
export function upstashFetch(stores: Map<string, Redis>): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const store = stores.get(url.host);
    if (!store) throw new TypeError(`fetch failed: unknown host ${url.host}`);
    const run = (cmd: unknown[]): Promise<unknown> => {
      const [name, ...args] = cmd as [string, ...unknown[]];
      const fn = (store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[
        name.toLowerCase()
      ];
      if (!fn) throw new Error(`ERR unknown command '${name}'`);
      return fn.apply(store, args);
    };
    const body = JSON.parse(String(init?.body)) as unknown[];
    const encode =
      new Headers(init?.headers).get("upstash-encoding") === "base64" ? b64 : (v: unknown) => v;
    let payload: unknown;
    if (url.pathname.endsWith("/multi-exec")) {
      const replies = await store.multi(body as string[][]).exec();
      payload = (replies ?? []).map(([err, result]) =>
        err ? { error: String((err as Error).message) } : { result: encode(result) },
      );
    } else if (url.pathname.endsWith("/pipeline")) {
      const out: unknown[] = [];
      for (const cmd of body as unknown[][]) {
        try {
          out.push({ result: encode(await run(cmd)) });
        } catch (e) {
          out.push({ error: (e as Error).message });
        }
      }
      payload = out;
    } else {
      try {
        payload = { result: encode(await run(body)) };
      } catch (e) {
        return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400 });
      }
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  };
}

const stores = new Map<string, Redis>();
const hosts = new WeakMap<Redis, string>();
const stubbedFetch = upstashFetch(stores);

/** An UpstashRedisSessionProvider over `shared` through the real @upstash/redis client. */
export function upstashProvider(
  shared: Redis,
  init: SessionConfigInit = {},
): UpstashRedisSessionProvider {
  // One fetch stub routes each emulated endpoint (one host per store) to its store.
  let host = hosts.get(shared);
  if (host === undefined) {
    host = `${randomUUID()}.upstash.test`;
    hosts.set(shared, host);
    stores.set(host, shared);
  }
  if (globalThis.fetch !== stubbedFetch) vi.stubGlobal("fetch", stubbedFetch);
  const client = new UpstashRedis({
    url: `https://${host}`,
    token: "test-token",
    automaticDeserialization: false,
    enableTelemetry: false,
    retry: false,
  });
  return new UpstashRedisSessionProvider(config({ ...init, provider: "upstash" }), { client });
}
