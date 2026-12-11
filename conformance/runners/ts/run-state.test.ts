// run-state conformance (02-WP2): RunStateManager over a recording Redis double must send the
// same commands, keys, TTLs and JSON bytes as Python, and read Python-written blobs.
import { fnmatch } from "@shyftlabs/continuum-core";
// from src: the package exports point at dist
import {
  RunStateManager,
  type RunStateRedis,
} from "../../../packages/agent/src/persistence/index.js";
import { RunState, type RunStatus } from "../../../packages/agent/src/types.js";
import { defineArea } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;

/** The generator's RecordingRedis: a dict store that logs every write and read. */
class RecordingRedis implements RunStateRedis {
  readonly log: unknown[][] = [];
  readonly data: Map<string, string>;
  constructor(stored: Record<string, string> = {}) {
    this.data = new Map(Object.entries(stored));
  }
  async ping(): Promise<string> {
    return "PONG";
  }
  async setex(key: string, ttl: number, value: string): Promise<void> {
    this.log.push(["setex", key, ttl, value]);
    this.data.set(key, value);
  }
  async sadd(key: string, member: string): Promise<void> {
    this.log.push(["sadd", key, member]);
  }
  async expire(key: string, ttl: number): Promise<void> {
    this.log.push(["expire", key, ttl]);
  }
  async get(key: string): Promise<string | null> {
    this.log.push(["get", key]);
    return this.data.get(key) ?? null;
  }
  async del(): Promise<number> {
    return 0;
  }
  async smembers(): Promise<string[]> {
    return [];
  }
  async keys(pattern: string): Promise<string[]> {
    return [...this.data.keys()].filter((k) => fnmatch(k, pattern));
  }
}

/** Runs `fn` with RunState.updateTimestamp frozen, as the generator does. */
async function frozen<T>(fn: () => Promise<T>): Promise<T> {
  const original = RunState.prototype.updateTimestamp;
  RunState.prototype.updateTimestamp = () => {};
  try {
    return await fn();
  } finally {
    RunState.prototype.updateTimestamp = original;
  }
}

async function manager(redis: RecordingRedis, ttl: number): Promise<RunStateManager> {
  const m = new RunStateManager({ client: redis, stateTtl: ttl });
  await m.ready;
  return m;
}

defineArea("run-state", {
  save: async (i: Any) => {
    const redis = new RecordingRedis();
    const m = await manager(redis, i.ttl);
    await frozen(() => m.save(RunState.fromDict(i.state)));
    return redis.log;
  },
  "update-status": async (i: Any) => {
    const redis = new RecordingRedis(i.stored);
    const m = await manager(redis, i.ttl);
    const out = await frozen(() => m.updateStatus(i.run_id, i.status as RunStatus, i.error));
    return { commands: redis.log, returned: out === null ? null : out.toDict() };
  },
  "list-active": async (i: Any) => {
    const m = await manager(new RecordingRedis(i.stored), 60);
    return (await m.listActive()).map((s) => s.runId).sort();
  },
});
