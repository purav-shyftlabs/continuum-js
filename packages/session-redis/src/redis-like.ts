// The small Redis surface the session providers use (spec 05 §4.7), with adapters for ioredis
// (and ioredis-mock) and for @upstash/redis. Values are always strings: the providers write
// Python-compatible JSON themselves and parse what they read.
import type { Redis as IoRedis } from "ioredis";

/** A MULTI/EXEC transaction: queued commands run atomically on `exec()`. */
export interface RedisTransactionLike {
  /** `SET key value EX seconds`. */
  set(key: string, value: string, exSeconds: number): RedisTransactionLike;
  expire(key: string, seconds: number): RedisTransactionLike;
  rpush(key: string, value: string): RedisTransactionLike;
  del(...keys: string[]): RedisTransactionLike;
  /** The command replies in order. Throws when any command failed or the transaction aborted. */
  exec(): Promise<unknown[]>;
}

/** The commands the session providers issue. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  /** `SET key value EX ex [NX]`; true when the value was written (false: NX lost). */
  set(key: string, value: string, options: { ex: number; nx?: boolean }): Promise<boolean>;
  exists(key: string): Promise<number>;
  rename(source: string, destination: string): Promise<unknown>;
  llen(key: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  del(...keys: string[]): Promise<number>;
  ping(): Promise<unknown>;
  multi(): RedisTransactionLike;
  /** Release the connection. */
  close(): Promise<void>;
}

const transactionAborted = (): Error =>
  Object.assign(new Error("Transaction aborted (EXEC returned null)"), { name: "ExecAbortError" });

/** A RedisLike over an ioredis (or ioredis-mock) client. `client` is the wrapped client. */
export function fromIoredis(client: IoRedis): RedisLike & { readonly client: IoRedis } {
  return {
    client,
    get: (key) => client.get(key),
    set: async (key, value, { ex, nx }) =>
      (nx
        ? await client.set(key, value, "EX", ex, "NX")
        : await client.set(key, value, "EX", ex)) === "OK",
    exists: (key) => client.exists(key),
    rename: (source, destination) => client.rename(source, destination),
    llen: (key) => client.llen(key),
    ltrim: (key, start, stop) => client.ltrim(key, start, stop),
    lrange: (key, start, stop) => client.lrange(key, start, stop),
    del: (...keys) => client.del(...keys),
    ping: () => client.ping(),
    multi() {
      const m = client.multi();
      const tx: RedisTransactionLike = {
        set(key, value, ex) {
          m.set(key, value, "EX", ex);
          return tx;
        },
        expire(key, seconds) {
          m.expire(key, seconds);
          return tx;
        },
        rpush(key, value) {
          m.rpush(key, value);
          return tx;
        },
        del(...keys) {
          m.del(...keys);
          return tx;
        },
        // ioredis resolves to [[err, reply], ...] or null; redis-py raises on the first error.
        async exec() {
          const replies = await m.exec();
          if (replies === null) throw transactionAborted();
          for (const [err] of replies) if (err) throw err;
          return replies.map(([, reply]) => reply);
        },
      };
      return tx;
    },
    async close() {
      // quit() on a never-connected lazy client would dial first; just drop it.
      if (client.status === "ready") await client.quit();
      else client.disconnect();
    },
  };
}

/** The parts of an `@upstash/redis` transaction the adapter queues commands on. */
export interface UpstashTransaction {
  set(key: string, value: string, opts: { ex: number }): unknown;
  expire(key: string, seconds: number): unknown;
  rpush(key: string, value: string): unknown;
  del(...keys: string[]): unknown;
  exec(): Promise<unknown[]>;
}

/**
 * The parts of an `@upstash/redis` `Redis` client the adapter uses. Construct it with
 * `automaticDeserialization: false` so stored strings stay byte-identical to Python's.
 */
export interface UpstashClient {
  get(key: string): Promise<unknown>;
  set(
    key: string,
    value: string,
    opts: { ex: number; nx: true } | { ex: number },
  ): Promise<unknown>;
  exists(...keys: string[]): Promise<number>;
  rename(source: string, destination: string): Promise<unknown>;
  llen(key: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<unknown[]>;
  del(...keys: string[]): Promise<number>;
  ping(): Promise<unknown>;
  multi(): UpstashTransaction;
}

const str = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** A RedisLike over an `@upstash/redis` client (REST; MULTI/EXEC is atomic there too). */
export function fromUpstash(client: UpstashClient): RedisLike & { readonly client: UpstashClient } {
  return {
    client,
    get: async (key) => {
      const v = await client.get(key);
      return v === null || v === undefined ? null : str(v);
    },
    set: async (key, value, { ex, nx }) =>
      (await client.set(key, value, nx ? { ex, nx: true } : { ex })) === "OK",
    exists: (key) => client.exists(key),
    rename: (source, destination) => client.rename(source, destination),
    llen: (key) => client.llen(key),
    ltrim: (key, start, stop) => client.ltrim(key, start, stop),
    lrange: async (key, start, stop) => (await client.lrange(key, start, stop)).map(str),
    del: (...keys) => client.del(...keys),
    ping: () => client.ping(),
    multi() {
      const t = client.multi();
      const tx: RedisTransactionLike = {
        set(key, value, ex) {
          t.set(key, value, { ex });
          return tx;
        },
        expire(key, seconds) {
          t.expire(key, seconds);
          return tx;
        },
        rpush(key, value) {
          t.rpush(key, value);
          return tx;
        },
        del(...keys) {
          t.del(...keys);
          return tx;
        },
        exec: () => t.exec(),
      };
      return tx;
    },
    // Stateless HTTP: nothing to release.
    close: async () => {},
  };
}
