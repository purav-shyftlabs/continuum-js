// Trace persistence (continuum.agent.trace.store). The runner depends only on the TraceStore
// interface; RedisTraceStore keeps one JSON key per run with a TTL on the session Redis.
import { getLogger, pyJsonDumps, pyJsonLoads, settings } from "@shyftlabs/continuum-core";
import { DecisionTrace } from "./types.js";

const logger = getLogger("continuum.agent.trace.store");

/** Minimal persistence surface for decision traces. */
export interface TraceStore {
  save(trace: DecisionTrace): Promise<void>;
  get(runId: string): Promise<DecisionTrace | null>;
  delete(runId: string): Promise<boolean>;
}

/** `isinstance(x, TraceStore)` for the runtime-checkable protocol. */
export function isTraceStore(x: unknown): x is TraceStore {
  const s = x as Partial<Record<keyof TraceStore, unknown>> | null;
  return (
    typeof s?.save === "function" && typeof s.get === "function" && typeof s.delete === "function"
  );
}

/** Persists nothing. Used when DECISION_TRACE_STORE=null. */
export class NullTraceStore implements TraceStore {
  async save(_trace: DecisionTrace): Promise<void> {}

  async get(_runId: string): Promise<DecisionTrace | null> {
    return null;
  }

  async delete(_runId: string): Promise<boolean> {
    return false;
  }
}

/** Process-local store for tests and ephemeral use. */
export class InMemoryTraceStore implements TraceStore {
  private readonly runs = new Map<string, DecisionTrace>();

  async save(trace: DecisionTrace): Promise<void> {
    this.runs.set(trace.runId, trace);
  }

  async get(runId: string): Promise<DecisionTrace | null> {
    return this.runs.get(runId) ?? null;
  }

  async delete(runId: string): Promise<boolean> {
    return this.runs.delete(runId);
  }
}

/** The Redis commands the store uses (ioredis, ioredis-mock, Upstash with automaticDeserialization off). */
export interface RedisLike {
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
}

/** Options of {@link RedisTraceStore}; `client` is used as-is, otherwise ioredis is loaded. */
export interface RedisTraceStoreOptions {
  client?: RedisLike;
  prefix?: string;
  ttlSeconds?: number;
  host?: string;
  port?: number;
  password?: string | null;
  db?: number;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function connect(o: RedisTraceStoreOptions): Promise<RedisLike> {
  // Next.js sets NEXT_RUNTIME at build time: its edge build drops this Node-only import.
  const mod = process.env.NEXT_RUNTIME === "edge" ? null : await import("ioredis");
  if (!mod)
    throw new Error("The Redis trace store needs Node.js: it cannot run on the edge runtime");
  const { Redis } = mod;
  const password = o.password !== undefined ? o.password : settings.sessionRedisPassword;
  const client = new Redis({
    host: o.host || settings.sessionRedisHost,
    port: o.port || settings.sessionRedisPort,
    password: password ?? undefined,
    db: o.db ?? 0,
    connectTimeout: 5000,
    commandTimeout: 5000,
    lazyConnect: true, // redis-py connects on the first command
    maxRetriesPerRequest: 1,
  });
  client.on("error", () => {}); // failures surface on the command and are logged there
  return client;
}

/**
 * Durable JSON-on-Redis trace store: key `{prefix}:{run_id}` holds `json.dumps(trace.to_dict())`,
 * expiring after `ttlSeconds`. Errors on save/get/delete are logged, never thrown into a run; a
 * stored value that does not parse does throw, as in Python.
 */
export class RedisTraceStore implements TraceStore {
  readonly prefix: string;
  readonly ttlSeconds: number;
  private readonly redis: Promise<RedisLike>;

  constructor(o: RedisTraceStoreOptions = {}) {
    this.prefix = o.prefix ?? "orchestrator:trace";
    this.ttlSeconds = o.ttlSeconds ?? 3600 * 24 * 14;
    this.redis = o.client ? Promise.resolve(o.client) : connect(o);
    this.redis.catch(() => {}); // a missing ioredis is reported by each call
  }

  /** The underlying client (Python `_redis`). */
  client(): Promise<RedisLike> {
    return this.redis;
  }

  key(runId: string): string {
    return `${this.prefix}:${runId}`;
  }

  async save(trace: DecisionTrace): Promise<void> {
    try {
      const value = pyJsonDumps(trace.toDict());
      await (await this.redis).setex(this.key(trace.runId), this.ttlSeconds, value);
    } catch (e) {
      logger.warning("Failed to persist decision trace %s: %s", trace.runId, message(e));
    }
  }

  async get(runId: string): Promise<DecisionTrace | null> {
    let blob: string | null;
    try {
      blob = await (await this.redis).get(this.key(runId));
    } catch (e) {
      logger.warning("Failed to read decision trace %s: %s", runId, message(e));
      return null;
    }
    if (blob === null) return null;
    return DecisionTrace.fromDict(pyJsonLoads(blob) as Record<string, unknown>);
  }

  async delete(runId: string): Promise<boolean> {
    try {
      return Boolean(await (await this.redis).del(this.key(runId)));
    } catch (e) {
      logger.warning("Failed to delete decision trace %s: %s", runId, message(e));
      return false;
    }
  }
}
