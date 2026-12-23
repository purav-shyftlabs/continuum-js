// Run State Manager (continuum.agent.persistence.state): RunState in Redis for pause/resume and
// recovery, on the same Redis as the session provider. Python's sync constructor connects; here the
// constructor starts `ready` and every async method awaits it (spec 02 §4.3).
import { getLogger, logOpts, pyJsonDumps, pyJsonLoads, settings } from "@shyftlabs/continuum-core";
import { RunStateNotFoundError, RunStatePersistenceError } from "../exceptions.js";
import { RunState, RunStatus } from "../types.js";

const logger = getLogger("continuum.agent.persistence.state");

/** The Redis commands the manager uses (ioredis or ioredis-mock). */
export interface RunStateRedis {
  ping(): Promise<unknown>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  sadd(key: string, member: string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
  keys(pattern: string): Promise<string[]>;
  /** TS-only: ioredis `set(key, value, "EX", seconds, "NX")`, for the atomic resume claim. */
  set?(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
  disconnect?(): void;
}

/** Options of {@link RunStateManager}; falsy host/port/password fall back to the session Redis. */
export interface RunStateManagerOptions {
  redisHost?: string | null;
  redisPort?: number | null;
  redisPassword?: string | null;
  redisDb?: number | null;
  /** TTL for state entries in seconds (default 24 hours). */
  stateTtl?: number;
  /** Start connecting immediately (default true). */
  autoInitialize?: boolean;
  /** A ready client (ioredis-mock in tests); otherwise ioredis is loaded. */
  client?: RunStateRedis;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/**
 * Manages agent run state persistence in Redis.
 *
 * Uses the same Redis instance as the session provider. State is stored with a TTL for automatic
 * cleanup. `initialize()` is async and idempotent; `ready` resolves to its result and never rejects.
 */
export class RunStateManager {
  static readonly KEY_PREFIX: string = "orchestrator:run_state";

  readonly ready: Promise<boolean>;
  private readonly host: string;
  private readonly port: number;
  private readonly password: string | null;
  private readonly db: number;
  private readonly stateTtl: number;
  private readonly injected: RunStateRedis | undefined;
  private redis: RunStateRedis | null = null;
  private initialized = false;
  private inFlight: Promise<boolean> | null = null;

  constructor(o: RunStateManagerOptions = {}) {
    this.host = o.redisHost || settings.sessionRedisHost;
    this.port = o.redisPort || settings.sessionRedisPort;
    this.password = o.redisPassword || settings.sessionRedisPassword;
    this.db = o.redisDb ?? settings.sessionRedisDb;
    this.stateTtl = o.stateTtl ?? 3600 * 24;
    this.injected = o.client;
    this.ready = o.autoInitialize === false ? Promise.resolve(false) : this.initialize();
  }

  /**
   * TS-only: claim a paused run for resume, atomically across processes (Redis `SET NX`, outside
   * the run-state keys). False when another resume holds the claim; null when no Redis client (or
   * one without `set`) can take it.
   */
  async claimResume(runId: string): Promise<boolean | null> {
    const redis = await this.client();
    if (!redis?.set) return null;
    return (
      (await redis.set(`orchestrator:resume_claim:${runId}`, "1", "EX", this.stateTtl, "NX")) ===
      "OK"
    );
  }

  /** TS-only: drop a resume claim (a resume that failed before answering any call). */
  async releaseResume(runId: string): Promise<void> {
    const redis = await this.client();
    if (redis) await redis.del(`orchestrator:resume_claim:${runId}`);
  }

  /** Whether the manager is initialized and has a client (false until `ready` resolves true). */
  get isEnabled(): boolean {
    return this.initialized && this.redis !== null;
  }

  /** Connect and ping Redis once; concurrent calls share one attempt. Returns success. */
  initialize(): Promise<boolean> {
    if (this.initialized) return Promise.resolve(true);
    this.inFlight ??= this.connect().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async connect(): Promise<boolean> {
    let client: RunStateRedis;
    if (this.injected) {
      client = this.injected;
    } else {
      let Redis: typeof import("ioredis").Redis;
      try {
        // Next.js sets NEXT_RUNTIME at build time: its edge build drops this Node-only import.
        const mod = process.env.NEXT_RUNTIME === "edge" ? null : await import("ioredis");
        if (!mod) throw new Error("ioredis needs Node.js");
        ({ Redis } = mod);
      } catch {
        logger.warning("Redis not installed, state persistence disabled");
        return false;
      }
      const r = new Redis({
        host: this.host,
        port: this.port,
        password: this.password ?? undefined,
        db: this.db,
        lazyConnect: true,
        connectTimeout: 5000,
        commandTimeout: 5000,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      r.on("error", () => {}); // failures surface on the command and are logged there
      client = r as unknown as RunStateRedis;
      try {
        await r.connect();
      } catch (e) {
        r.disconnect();
        return this.connectFailed(e);
      }
    }
    try {
      await client.ping();
    } catch (e) {
      client.disconnect?.();
      return this.connectFailed(e);
    }
    this.redis = client;
    this.initialized = true;
    logger.info(
      "Run state manager initialized",
      logOpts({ extra: { redis_host: this.host, redis_port: this.port } }),
    );
    return true;
  }

  private connectFailed(e: unknown): false {
    logger.warning(
      "Failed to connect to Redis for state persistence: %s",
      errText(e),
      logOpts({ extra: { error: errText(e) } }),
    );
    return false;
  }

  /** Redis key of a run state. */
  getKey(runId: string): string {
    return `${RunStateManager.KEY_PREFIX}:${runId}`;
  }

  /** Redis key of an index set (`session` or `user`). */
  getIndexKey(indexType: string, value: string): string {
    return `${RunStateManager.KEY_PREFIX}:idx:${indexType}:${value}`;
  }

  // The client, once `ready` settled and the manager is enabled.
  private async client(): Promise<RunStateRedis | null> {
    await this.ready;
    return this.isEnabled ? this.redis : null;
  }

  /** Save run state with the TTL and update the session/user indexes. Throws RunStatePersistenceError. */
  async save(state: RunState): Promise<void> {
    const redis = await this.client();
    if (!redis) return;
    try {
      state.updateTimestamp();
      const key = this.getKey(state.runId);
      const stateJson = pyJsonDumps(state.toDict());
      await redis.setex(key, this.stateTtl, stateJson);
      for (const [type, id] of [
        ["session", state.sessionId],
        ["user", state.userId],
      ] as const) {
        if (!id) continue;
        const idxKey = this.getIndexKey(type, id);
        await redis.sadd(idxKey, state.runId);
        await redis.expire(idxKey, this.stateTtl);
      }
      logger.debug(
        "Saved run state: %s",
        state.runId,
        logOpts({ extra: { run_id: state.runId, status: state.status } }),
      );
    } catch (e) {
      logger.error(
        "Failed to save run state: %s",
        errText(e),
        logOpts({ extra: { run_id: state.runId, error: errText(e) } }),
      );
      throw new RunStatePersistenceError(`Failed to save run state: ${errText(e)}`, {
        runId: state.runId,
        originalError: asError(e),
      });
    }
  }

  /** Load run state; `null` when disabled, missing, or on any error. */
  async load(runId: string): Promise<RunState | null> {
    const redis = await this.client();
    if (!redis) return null;
    try {
      const stateJson = await redis.get(this.getKey(runId));
      if (!stateJson) return null;
      return RunState.fromDict(pyJsonLoads(stateJson) as Record<string, unknown>);
    } catch (e) {
      logger.error(
        "Failed to load run state: %s",
        errText(e),
        logOpts({ extra: { run_id: runId, error: errText(e) } }),
      );
      return null;
    }
  }

  /** Load run state or throw RunStateNotFoundError. */
  async loadOrRaise(runId: string): Promise<RunState> {
    const state = await this.load(runId);
    if (state === null) throw new RunStateNotFoundError({ runId });
    return state;
  }

  /** Set the status (and `metadata.error` when given); returns the saved state or `null` if not found. */
  async updateStatus(
    runId: string,
    status: RunStatus,
    error: string | null = null,
  ): Promise<RunState | null> {
    const state = await this.load(runId);
    if (state === null) return null;
    state.status = status;
    if (error) state.metadata.error = error;
    await this.save(state);
    return state;
  }

  /** Delete a run state (index entries stay); true if a key was removed. */
  async delete(runId: string): Promise<boolean> {
    const redis = await this.client();
    if (!redis) return false;
    try {
      return (await redis.del(this.getKey(runId))) > 0;
    } catch (e) {
      logger.error(
        "Failed to delete run state: %s",
        errText(e),
        logOpts({ extra: { run_id: runId, error: errText(e) } }),
      );
      return false;
    }
  }

  /** Run ids of a session (any order); `[]` on errors. */
  listBySession(sessionId: string): Promise<string[]> {
    return this.members(this.getIndexKey("session", sessionId));
  }

  /** Run ids of a user (any order); `[]` on errors. */
  listByUser(userId: string): Promise<string[]> {
    return this.members(this.getIndexKey("user", userId));
  }

  private async members(idxKey: string): Promise<string[]> {
    const redis = await this.client();
    if (!redis) return [];
    try {
      return [...(await redis.smembers(idxKey))];
    } catch {
      return [];
    }
  }

  /** Every RUNNING state under `run_*` keys (KEYS scan, as in Python); `[]` on any error. */
  async listActive(): Promise<RunState[]> {
    const redis = await this.client();
    if (!redis) return [];
    try {
      const active: RunState[] = [];
      for (const key of await redis.keys(`${RunStateManager.KEY_PREFIX}:run_*`)) {
        const stateJson = await redis.get(key);
        if (!stateJson) continue;
        const state = RunState.fromDict(pyJsonLoads(stateJson) as Record<string, unknown>);
        if (state.status === RunStatus.RUNNING) active.push(state);
      }
      return active;
    } catch (e) {
      logger.error("Failed to list active states: %s", errText(e));
      return [];
    }
  }

  /** Close the Redis connection; the manager is then disabled until `initialize()` runs again. */
  close(): void {
    try {
      this.redis?.disconnect?.();
    } catch {
      // ignored, as in Python
    }
    this.initialized = false;
  }
}

// Global state manager
let globalStateManager: RunStateManager | null = null;
let globalInitialized = false;

/**
 * Initialize the global run state manager once; later calls report whether it is enabled. Async in
 * TS (Python connects synchronously).
 */
export async function initializeGlobalStateManager(
  redisHost: string | null = null,
  redisPort: number | null = null,
  stateTtl: number = 3600 * 24,
): Promise<boolean> {
  if (!globalInitialized) {
    globalStateManager = new RunStateManager({ redisHost, redisPort, stateTtl });
    globalInitialized = true;
  }
  if (globalStateManager === null) return false;
  await globalStateManager.ready;
  return globalStateManager.isEnabled;
}

/** The global run state manager, created (and connecting) on first use. */
export function getGlobalStateManager(): RunStateManager {
  if (globalStateManager === null) {
    globalStateManager = new RunStateManager();
    globalInitialized = true;
  }
  return globalStateManager;
}
