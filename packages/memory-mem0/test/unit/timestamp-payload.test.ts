// TS-only (spec 05 §4.6 item 6): the timestamp payload wrapper that lets Python and TS share one
// vector collection. Stored payloads carry Python's snake_case keys; mem0ai sees camelCase.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  fromStoredPayload,
  normalizeTimestampPayloads,
  toStoredPayload,
} from "../../src/timestamp-payload.js";

const iso = fc.date({ noInvalidDate: true }).map((d) => d.toISOString());
const extra = fc.dictionary(
  fc.string().filter((k) => !/^(created|updated)(_a|A)t$/.test(k) && k !== "__proto__"),
  fc.jsonValue(),
);
const tsPayload = fc.record({ createdAt: iso, updatedAt: iso }, { requiredKeys: ["createdAt"] });

/** A minimal in-memory store with mem0ai's VectorStore shape. */
class FakeStore {
  rows = new Map<string, Record<string, unknown>>();
  async insert(_v: unknown, ids: string[], payloads: Record<string, unknown>[]) {
    for (const [i, id] of ids.entries()) this.rows.set(id, payloads[i] as Record<string, unknown>);
  }
  async update(id: string, _v: unknown, payload: Record<string, unknown>) {
    this.rows.set(id, payload);
  }
  async get(id: string) {
    const payload = this.rows.get(id);
    return payload ? { id, payload } : null;
  }
  async search() {
    return [...this.rows].map(([id, payload]) => ({ id, payload, score: 1 }));
  }
  async list() {
    const rows = [...this.rows].map(([id, payload]) => ({ id, payload }));
    return [rows, rows.length];
  }
}

describe("timestamp payload normalisation", () => {
  it("stores Python's keys and reads mem0ai's keys back unchanged", () => {
    fc.assert(
      fc.property(extra, tsPayload, (rest, ts) => {
        const payload = { ...rest, ...ts };
        const stored = toStoredPayload(payload) as Record<string, unknown>;
        expect(stored.created_at).toBe(ts.createdAt);
        expect(stored.updated_at).toBe(ts.updatedAt);
        expect("createdAt" in stored || "updatedAt" in stored).toBe(false);
        expect(fromStoredPayload(stored)).toEqual(payload);
      }),
    );
  });

  it("a Python-written payload reads with camelCase timestamps and keeps every other key", () => {
    fc.assert(
      fc.property(extra, iso, (rest, at) => {
        const read = fromStoredPayload({ ...rest, created_at: at, updated_at: at });
        expect(read).toEqual({ ...rest, createdAt: at, updatedAt: at });
      }),
    );
  });

  it("wraps the store set before and after the call, and every read path", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), tsPayload, async (late, ts) => {
        const store = new FakeStore();
        const memory: { vectorStore?: unknown } = late ? {} : { vectorStore: store };
        normalizeTimestampPayloads(memory);
        normalizeTimestampPayloads(memory); // idempotent
        if (late) memory.vectorStore = store;
        const vs = memory.vectorStore as FakeStore;
        await vs.insert([], ["a"], [{ data: "x", ...ts }]);
        expect(store.rows.get("a")).toEqual(toStoredPayload({ data: "x", ...ts }));
        const want = { data: "x", ...ts };
        expect((await vs.get("a"))?.payload).toEqual(want);
        expect((await vs.search())[0]?.payload).toEqual(want);
        expect(((await vs.list())[0] as { payload: unknown }[])[0]?.payload).toEqual(want);
        await vs.update("a", [], { data: "y", ...ts });
        expect(store.rows.get("a")?.created_at).toBe(ts.createdAt);
      }),
      { numRuns: 20 },
    );
  });
});
