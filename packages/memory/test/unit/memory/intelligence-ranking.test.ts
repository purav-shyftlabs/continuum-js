// TS-only: IntelligentMemoryClient's read side (spec 05 §3.10), which Python has no unit tests for:
// time decay buckets, the blended re-rank, entity search, the latest profile, and prune.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { MemoryClient, MemoryEntry, MemorySearchResult } from "../../../src/index.js";
import { runs } from "../client-helpers.js";
import { intelClient } from "./intelligence-helpers.js";

const DAY = 86_400_000;
const bucket = (days: number) => (days < 1 ? 0.3 : days < 7 ? 0.1 : days < 90 ? 0 : -0.2);
const entry = (id: string, metadata: Record<string, unknown>, score: number | null = null) =>
  new MemoryEntry({ id, memory: `m-${id}`, metadata, score });
const ageMs = fc.integer({ min: -5 * DAY, max: 400 * DAY });

function searchReturns(entries: MemoryEntry[]) {
  const spy = vi
    .spyOn(MemoryClient.prototype, "search")
    .mockImplementation(
      async (q, o = {}) =>
        new MemorySearchResult({ results: [...entries], query: q, limit: o.limit ?? 5 }),
    );
  return spy;
}

describe("time decay", () => {
  it("follows the day buckets of the stored_at age (timedelta.days floors)", () => {
    fc.assert(
      fc.property(ageMs, (age) => {
        const now = new Date(Date.UTC(2026, 0, 1));
        const storedAt = new Date(now.getTime() - age).toISOString().replace("Z", "+00:00");
        expect(intelClient()._timeDecay(entry("a", { stored_at: storedAt }), now)).toBe(
          bucket(Math.floor(age / DAY)),
        );
      }),
      runs,
    );
  });

  it("is 0 for a missing or unreadable timestamp", () => {
    fc.assert(
      fc.property(fc.constantFrom(undefined, "", "yesterday", 42), (raw) => {
        const meta = raw === undefined ? {} : { stored_at: raw };
        expect(intelClient()._timeDecay(entry("a", meta), new Date())).toBe(0);
      }),
      runs,
    );
  });
});

describe("re-rank", () => {
  it("blends score, importance and decay and sorts stably, descending", () => {
    const row = fc.record({
      score: fc.option(fc.double({ min: 0, max: 1, noNaN: true })),
      importance: fc.option(fc.constantFrom(0.1, 0.25, 0.5, 0.8, 0.95)),
    });
    fc.assert(
      fc.property(fc.array(row, { maxLength: 8 }), (rows) => {
        const entries = rows.map((r, i) =>
          entry(String(i), r.importance === null ? {} : { importance: r.importance }, r.score),
        );
        const out = intelClient({ enable_decay: false })._rerank(
          new MemorySearchResult({ results: entries, query: "q", limit: 10 }),
        ).results;
        const want = rows
          .map((r, i) => ({ i, s: (r.score ?? 0.5) * 0.6 + (r.importance ?? 0.5) * 0.3 }))
          .sort((a, b) => b.s - a.s);
        expect(out.map((e) => e.id)).toEqual(want.map((w) => String(w.i)));
        expect(out.map((e) => e.score)).toEqual(want.map((w) => w.s));
      }),
      runs,
    );
  });
});

describe("entities, profile and prune", () => {
  it("searchEntities keeps entity rows, up to limit, with their extra metadata", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.boolean(), { maxLength: 8 }),
        async (limit, kinds) => {
          const rows = kinds.map((isEntity, i) =>
            entry(
              String(i),
              isEntity
                ? {
                    memory_type: "entity",
                    entity_name: `n${i}`,
                    entity_type: "person",
                    importance: 0.8,
                    role: "cto",
                  }
                : {},
            ),
          );
          const spy = searchReturns(rows);
          const out = await intelClient().searchEntities("q", { userId: "u1", limit });
          expect(spy.mock.calls[0]?.[1]).toEqual({ userId: "u1", limit: limit * 4 });
          spy.mockRestore();
          const expected = rows.filter((_, i) => kinds[i]).slice(0, limit);
          expect(out).toEqual(
            expected.map((e) => ({
              name: e.metadata.entity_name,
              type: "person",
              score: null,
              memory: e.memory,
              role: "cto",
            })),
          );
        },
      ),
      runs,
    );
  });

  it("getUserProfile reads the latest profile_json, first of equal stored_at", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 6 }),
        async (stamps) => {
          const rows = stamps.map((s, i) =>
            entry(String(i), {
              memory_type: "user_profile",
              stored_at: `2026-01-0${s + 1}`,
              profile_json: JSON.stringify({ i }),
            }),
          );
          const spy = searchReturns(rows);
          const first = stamps.indexOf(Math.max(...stamps));
          expect(await intelClient().getUserProfile("u1")).toEqual({ i: first });
          spy.mockRestore();
        },
      ),
      runs,
    );
  });

  it("prune deletes plain rows below the cutoff and never entity or profile rows", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("fact", "entity", "user_profile"), { maxLength: 8 }),
        async (types) => {
          const old = "2020-01-01T00:00:00+00:00"; // decay -0.2
          const rows = types.map((t, i) =>
            entry(String(i), { memory_type: t, importance: 0.1, stored_at: old }),
          );
          const getAll = vi.spyOn(MemoryClient.prototype, "getAll").mockResolvedValue(rows);
          const del = vi.spyOn(MemoryClient.prototype, "delete").mockResolvedValue(true);
          const n = await intelClient().prune({ userId: "u1" });
          expect(n).toBe(types.filter((t) => t === "fact").length);
          expect(del.mock.calls.map((c) => c[0])).toEqual(
            rows.filter((_, i) => types[i] === "fact").map((r) => r.id),
          );
          getAll.mockRestore();
          del.mockRestore();
        },
      ),
      runs,
    );
  });
});
