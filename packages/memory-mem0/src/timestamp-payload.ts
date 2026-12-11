// TS-only (spec 05 §4.6 item 6, 05-WP8): the payload-normalising vector-store wrapper that lets
// Python and TS share one vector collection. Python mem0 stores `created_at`/`updated_at`; mem0ai
// stores `createdAt`/`updatedAt`. The wrapper writes the Python spelling and hands mem0ai its own
// spelling on every read, so a row keeps its timestamps whichever runtime wrote or reads it.

import { ContextVar } from "@shyftlabs/continuum-core";

type Payload = Record<string, unknown>;
type Hit = { payload?: Payload } | null | undefined;
type Store = Record<string | symbol, unknown>;

const PAIRS = [
  ["createdAt", "created_at"],
  ["updatedAt", "updated_at"],
] as const;
const WRAPPED = Symbol.for("continuum.mem0.timestampPayload");

/** mem0ai payload → stored payload: camelCase timestamps become Python's snake_case keys. */
export function toStoredPayload(payload: Payload | undefined): Payload | undefined {
  if (!payload) return payload;
  const out = { ...payload };
  for (const [camel, snake] of PAIRS) {
    if (out[camel] !== undefined) out[snake] ??= out[camel];
    delete out[camel];
  }
  return out;
}

/** Stored payload → mem0ai payload: snake_case timestamps become mem0ai's camelCase keys. */
export function fromStoredPayload(payload: Payload | undefined): Payload | undefined {
  if (!payload) return payload;
  const out = { ...payload };
  for (const [camel, snake] of PAIRS) {
    if (out[snake] !== undefined) out[camel] ??= out[snake];
    delete out[snake];
  }
  return out;
}

// Python mem0's update REPLACES the payload with the caller's metadata plus these keys; mem0ai merges.
// The mem0ai-only keys (textLemmatized, attributedTo, expiration_date) stay so BM25 and expiry work.
const CORE_KEYS = new Set([
  "data",
  "hash",
  "createdAt",
  "updatedAt",
  "created_at",
  "updated_at",
  "user_id",
  "agent_id",
  "run_id",
  "actor_id",
  "role",
  "textLemmatized",
  "attributedTo",
  "expiration_date",
]);
const replaceWith = new ContextVar<Payload | null>("continuum_mem0_replace_payload", {
  default: null,
});

/**
 * Run `fn` (a mem0 `update`) so the store write REPLACES the row's payload with `metadata` plus
 * mem0's core keys, as Python mem0 does, instead of mem0ai's merge.
 */
export function replacingPayload<R>(metadata: Payload, fn: () => R): R {
  return replaceWith.run(metadata, fn);
}

/** The payload with every non-core key the active replace scope did not pass dropped. */
export function applyReplace(payload: Payload | undefined): Payload | undefined {
  const keep = replaceWith.get();
  if (!payload || !keep) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([k]) => CORE_KEYS.has(k) || k in keep));
}

const readHit = <T extends Hit>(hit: T): T =>
  hit?.payload ? { ...hit, payload: fromStoredPayload(hit.payload) } : hit;

function wrapStore(store: unknown): unknown {
  if (!store || typeof store !== "object" || (store as Store)[WRAPPED]) return store;
  const s = store as Store;
  const call = (name: string) => (s[name] as (...a: unknown[]) => Promise<unknown>).bind(s);
  const has = (name: string) => typeof s[name] === "function";
  if (has("insert")) {
    const insert = call("insert");
    s.insert = (vectors: unknown, ids: unknown, payloads?: Payload[]) =>
      insert(vectors, ids, payloads?.map(toStoredPayload));
  }
  if (has("update")) {
    const update = call("update");
    s.update = (id: unknown, vector: unknown, payload?: Payload) =>
      update(id, vector, toStoredPayload(applyReplace(payload)));
  }
  if (has("get")) {
    const get = call("get");
    s.get = async (...a: unknown[]) => readHit((await get(...a)) as Hit);
  }
  for (const name of ["search", "keywordSearch"]) {
    if (!has(name)) continue;
    const fn = call(name);
    s[name] = async (...a: unknown[]) => {
      const hits = await fn(...a);
      return Array.isArray(hits) ? hits.map(readHit) : hits;
    };
  }
  if (has("list")) {
    const list = call("list");
    s.list = async (...a: unknown[]) => {
      const res = await list(...a);
      if (!Array.isArray(res) || !Array.isArray(res[0])) return res;
      return [res[0].map(readHit), ...res.slice(1)];
    };
  }
  s[WRAPPED] = true;
  return s;
}

/**
 * Normalise the timestamp keys of every payload `memory.vectorStore` writes or reads. mem0ai may
 * create its store after the constructor returns (dimension probe), so a later assignment is
 * wrapped too. Call it after any other patch of the store's methods (e.g. the Milvus `list`).
 */
export function normalizeTimestampPayloads(memory: object): void {
  let store = wrapStore((memory as Store).vectorStore);
  Object.defineProperty(memory, "vectorStore", {
    configurable: true,
    enumerable: true,
    get: () => store,
    set: (v: unknown) => {
      store = wrapStore(v);
    },
  });
}
