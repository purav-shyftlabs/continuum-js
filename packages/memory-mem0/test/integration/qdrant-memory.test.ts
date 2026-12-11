// Ported from tests/integration/test_qdrant_memory.py @ continuum 2.1.0 (fa2f7de)
// Real Qdrant on QDRANT_HOST:QDRANT_PORT (default localhost:6333); skipped when it is not reachable
// or @qdrant/js-client-rest is not installed. Vectors are generated.
import { test } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect } from "vitest";

interface Qdrant {
  getCollections(): Promise<{ collections: { name: string }[] }>;
  createCollection(
    name: string,
    o: { vectors: { size: number; distance: string } },
  ): Promise<unknown>;
  deleteCollection(name: string): Promise<unknown>;
  upsert(
    name: string,
    o: { wait: boolean; points: { id: number; vector: number[]; payload: object }[] },
  ): Promise<unknown>;
  query(
    name: string,
    o: { query: number[]; limit: number },
  ): Promise<{ points: { id: number | string }[] }>;
}

const vector = fc.array(fc.float({ min: Math.fround(0.01), max: 1, noNaN: true }), {
  minLength: 4,
  maxLength: 4,
});

describe("TestQdrantIntegration", () => {
  test("test_qdrant_is_healthy", async ({ realQdrant }) => {
    expect(await (realQdrant as unknown as Qdrant).getCollections()).toBeDefined();
  });

  test("test_create_and_delete_collection", async ({ realQdrant, testId }) => {
    const q = realQdrant as unknown as Qdrant;
    const name = `test-collection-${testId}`;
    await q.createCollection(name, { vectors: { size: 4, distance: "Cosine" } });
    try {
      expect((await q.getCollections()).collections.map((c) => c.name)).toContain(name);
    } finally {
      await q.deleteCollection(name);
    }
  });

  test("test_upsert_and_search_vectors", async ({ realQdrant, testId }) => {
    const q = realQdrant as unknown as Qdrant;
    const name = `test-vectors-${testId}`;
    await q.createCollection(name, { vectors: { size: 4, distance: "Cosine" } });
    try {
      const [a, b] = fc.sample(fc.tuple(vector, vector), 1)[0] as [number[], number[]];
      await q.upsert(name, {
        wait: true,
        points: [
          { id: 1, vector: a, payload: { text: "hello" } },
          { id: 2, vector: b, payload: { text: "world" } },
        ],
      });
      const results = await q.query(name, { query: a, limit: 2 });
      expect(results.points).toHaveLength(2);
      // The closest point to a stored vector is that point (cosine similarity 1).
      expect(results.points[0]?.id).toBe(1);
    } finally {
      await q.deleteCollection(name);
    }
  });
});
