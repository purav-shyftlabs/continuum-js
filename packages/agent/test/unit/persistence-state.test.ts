// TS-only: new RunStateManager suite (spec 02 §6 WP2); Python has no unit test of persistence/state.py.
// RunStateManager (continuum.agent.persistence.state) over ioredis-mock: key formats, TTL, indexes,
// load/update/delete/list semantics, disabled and failure paths, and the global helpers (spec 02
// §3.10, §4.3). Run states are generated.
import { randomUUID } from "node:crypto";
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import type { Redis } from "ioredis";
import RedisMock from "ioredis-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunStateNotFoundError, RunStatePersistenceError } from "../../src/exceptions.js";
import { RunStateManager, type RunStateRedis } from "../../src/persistence/index.js";
import { RunState, RunStatus } from "../../src/types.js";

// The ioredis the manager imports when no client is injected (the global helpers).
vi.mock("ioredis", async () => ({ Redis: (await import("ioredis-mock")).default }));

const newMock = (): Redis => new RedisMock({ host: `mock-${randomUUID()}` }) as unknown as Redis;
const P = "orchestrator:run_state";
const STATUSES = Object.values(RunStatus);
const id = fc.oneof(fc.constant(""), fc.constant(null), fc.string({ minLength: 1, maxLength: 12 }));
const runState = fc
  .record({
    runId: fc.stringMatching(/^(run|job)_[0-9a-f]{8}$/),
    sessionId: id,
    userId: id,
    status: fc.constantFrom(...STATUSES),
    turnCount: fc.nat(30),
    metadata: fc.dictionary(fc.string({ maxLength: 6 }), fc.oneof(fc.string(), fc.integer())),
  })
  .map((init) => new RunState(init));

async function manager(ttl?: number): Promise<{ m: RunStateManager; redis: Redis }> {
  const redis = newMock();
  const m = new RunStateManager({ client: redis as unknown as RunStateRedis, stateTtl: ttl });
  expect(await m.ready).toBe(true);
  return { m, redis };
}

const asyncRun = (p: fc.IAsyncProperty<unknown[]>): Promise<void> => fc.assert(p, { numRuns: 25 });

describe("RunStateManager", () => {
  it("save writes json.dumps(to_dict()) under the run key with the TTL and indexes truthy ids", async () => {
    await asyncRun(
      fc.asyncProperty(runState, fc.integer({ min: 60, max: 10 ** 6 }), async (state, ttl) => {
        const { m, redis } = await manager(ttl);
        await m.save(state);
        const key = `${P}:${state.runId}`;
        expect(m.getKey(state.runId)).toBe(key);
        expect(await redis.get(key)).toBe(pyJsonDumps(state.toDict()));
        expect(await redis.ttl(key)).toBe(ttl);
        for (const [type, v] of [
          ["session", state.sessionId],
          ["user", state.userId],
        ] as const) {
          const idx = `${P}:idx:${type}:${v}`;
          if (v) {
            expect(m.getIndexKey(type, v)).toBe(idx);
            expect(await redis.smembers(idx)).toEqual([state.runId]);
            expect(await redis.ttl(idx)).toBe(ttl);
          } else {
            expect(await redis.keys(`${P}:idx:${type}:*`)).toEqual([]);
          }
        }
      }),
    );
  });

  it("save refreshes updated_at and load round-trips the state", async () => {
    await asyncRun(
      fc.asyncProperty(runState, async (state) => {
        const { m } = await manager();
        const spy = vi.spyOn(state, "updateTimestamp");
        await m.save(state);
        expect(spy).toHaveBeenCalledTimes(1);
        const loaded = await m.load(state.runId);
        expect(loaded).toBeInstanceOf(RunState);
        expect(pyJsonDumps(loaded?.toDict())).toBe(pyJsonDumps(state.toDict()));
        expect(await m.load(`${state.runId}x`)).toBeNull();
        await expect(m.loadOrRaise(`${state.runId}x`)).rejects.toBeInstanceOf(
          RunStateNotFoundError,
        );
        expect((await m.loadOrRaise(state.runId)).runId).toBe(state.runId);
      }),
    );
  });

  it("update_status sets the status and metadata.error only when the error is truthy", async () => {
    await asyncRun(
      fc.asyncProperty(
        runState,
        fc.constantFrom(...STATUSES),
        fc.oneof(fc.constant(null), fc.constant(""), fc.string({ minLength: 1 })),
        async (state, status, error) => {
          const { m } = await manager();
          expect(await m.updateStatus(state.runId, status, error)).toBeNull();
          const hadError = Object.hasOwn(state.metadata, "error");
          const prior = state.metadata.error;
          await m.save(state);
          const out = await m.updateStatus(state.runId, status, error);
          expect(out?.status).toBe(status);
          const stored = await m.load(state.runId);
          expect(stored?.status).toBe(status);
          if (error) expect(stored?.metadata.error).toBe(error);
          else if (hadError) expect(stored?.metadata.error).toBe(prior);
          else expect(Object.hasOwn(stored?.metadata ?? {}, "error")).toBe(false);
        },
      ),
    );
  });

  it("delete returns whether a key went away and leaves the indexes", async () => {
    await asyncRun(
      fc.asyncProperty(runState, async (state) => {
        const { m } = await manager();
        expect(await m.delete(state.runId)).toBe(false);
        await m.save(state);
        expect(await m.delete(state.runId)).toBe(true);
        expect(await m.load(state.runId)).toBeNull();
        if (state.sessionId) expect(await m.listBySession(state.sessionId)).toEqual([state.runId]);
        if (state.userId) expect(await m.listByUser(state.userId)).toEqual([state.runId]);
      }),
    );
  });

  it("list_by_session / list_by_user return every run id of the index (any order)", async () => {
    await asyncRun(
      fc.asyncProperty(fc.array(runState, { maxLength: 6 }), async (states) => {
        const { m } = await manager();
        for (const s of states) {
          s.sessionId = s.turnCount % 2 ? "s-odd" : "s-even";
          s.userId = "u";
          await m.save(s);
        }
        const ids = (pred: (s: RunState) => boolean): string[] =>
          [...new Set(states.filter(pred).map((s) => s.runId))].sort();
        expect((await m.listBySession("s-odd")).sort()).toEqual(ids((s) => s.turnCount % 2 === 1));
        expect((await m.listBySession("s-even")).sort()).toEqual(ids((s) => s.turnCount % 2 === 0));
        expect((await m.listByUser("u")).sort()).toEqual(ids(() => true));
        expect(await m.listByUser("nobody")).toEqual([]);
      }),
    );
  });

  it("list_active returns the RUNNING states under run_* keys only", async () => {
    await asyncRun(
      fc.asyncProperty(fc.array(runState, { maxLength: 8 }), async (states) => {
        const { m } = await manager();
        const last = new Map<string, RunState>();
        for (const s of states) {
          await m.save(s);
          last.set(s.runId, s);
        }
        const want = [...last.values()]
          .filter((s) => s.runId.startsWith("run_") && s.status === RunStatus.RUNNING)
          .map((s) => s.runId)
          .sort();
        expect((await m.listActive()).map((s) => s.runId).sort()).toEqual(want);
      }),
    );
  });

  it("is a no-op when disabled (auto_initialize=False) and close disables it", async () => {
    await asyncRun(
      fc.asyncProperty(runState, async (state) => {
        const redis = newMock();
        const off = new RunStateManager({
          client: redis as unknown as RunStateRedis,
          autoInitialize: false,
        });
        expect(await off.ready).toBe(false);
        expect(off.isEnabled).toBe(false);
        await off.save(state);
        expect(await redis.keys("*")).toEqual([]);
        expect(await off.load(state.runId)).toBeNull();
        expect(await off.updateStatus(state.runId, RunStatus.FAILED)).toBeNull();
        expect(await off.delete(state.runId)).toBe(false);
        expect(await off.listBySession("s")).toEqual([]);
        expect(await off.listByUser("u")).toEqual([]);
        expect(await off.listActive()).toEqual([]);
        // initialize() later enables it; close() disables it again.
        expect(await Promise.all([off.initialize(), off.initialize()])).toEqual([true, true]);
        expect(off.isEnabled).toBe(true);
        off.close();
        expect(off.isEnabled).toBe(false);
        await off.save(state);
        expect(await redis.keys("*")).toEqual([]);
      }),
    );
  });

  it("logs and stays disabled when the connection check fails", async () => {
    const logs = captureLogs();
    const client = { ping: () => Promise.reject(new Error("connection refused")) };
    const m = new RunStateManager({ client: client as unknown as RunStateRedis });
    expect(await m.ready).toBe(false);
    expect(m.isEnabled).toBe(false);
    const rec = logs.records.find((r) => r.levelname === "WARNING");
    expect(rec?.getMessage()).toBe(
      "Failed to connect to Redis for state persistence: connection refused",
    );
    expect(rec?.name).toBe("continuum.agent.persistence.state");
  });

  it("logs the initialization with host and port", async () => {
    const logs = captureLogs();
    const m = new RunStateManager({
      client: newMock() as unknown as RunStateRedis,
      redisHost: "h",
      redisPort: 1234,
    });
    await m.ready;
    const rec = logs.records.find((r) => r.getMessage() === "Run state manager initialized");
    expect(rec?.extra).toMatchObject({ redis_host: "h", redis_port: 1234 });
  });

  it("save failures raise RunStatePersistenceError; load/delete/list failures are swallowed", async () => {
    await asyncRun(
      fc.asyncProperty(runState, fc.string({ minLength: 1 }), async (state, why) => {
        const { m, redis } = await manager();
        const boom = (): Promise<never> => Promise.reject(new Error(why));
        Object.assign(redis, { setex: boom, get: boom, del: boom, smembers: boom, keys: boom });
        const err = await m.save(state).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RunStatePersistenceError);
        expect((err as RunStatePersistenceError).name).toBe("RunStatePersistenceError");
        expect((err as Error).message).toBe(`Failed to save run state: ${why}`);
        expect((err as RunStatePersistenceError).runId).toBe(state.runId);
        expect((err as RunStatePersistenceError).originalError?.message).toBe(why);
        expect(await m.load(state.runId)).toBeNull();
        expect(await m.delete(state.runId)).toBe(false);
        expect(await m.listBySession("s")).toEqual([]);
        expect(await m.listActive()).toEqual([]);
      }),
    );
  });

  it("load returns null for a value that is not a run state", async () => {
    const logs = captureLogs();
    const { m, redis } = await manager();
    await redis.set(`${P}:run_bad`, "{not json");
    expect(await m.load("run_bad")).toBeNull();
    expect(logs.records.some((r) => r.getMessage().startsWith("Failed to load run state: "))).toBe(
      true,
    );
    // list_active gives up on the whole scan, as in Python.
    expect(await m.listActive()).toEqual([]);
  });
});

describe("global state manager", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("initialize_global_state_manager runs once; get_global_state_manager auto-initializes", async () => {
    const mod = await import("../../src/persistence/state.js");
    expect(await mod.initializeGlobalStateManager(`g-${randomUUID()}`, 6380, 60)).toBe(true);
    const first = mod.getGlobalStateManager();
    expect(first.isEnabled).toBe(true);
    expect(await mod.initializeGlobalStateManager("other", 1, 1)).toBe(true);
    expect(mod.getGlobalStateManager()).toBe(first);

    vi.resetModules();
    const fresh = await import("../../src/persistence/state.js");
    const auto = fresh.getGlobalStateManager();
    expect(auto).toBeInstanceOf(fresh.RunStateManager);
    expect(fresh.getGlobalStateManager()).toBe(auto);
    expect(await auto.ready).toBe(true);
    expect(await fresh.initializeGlobalStateManager()).toBe(true);
  });
});
