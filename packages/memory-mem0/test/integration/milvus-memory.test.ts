// Ported from tests/integration/test_milvus_memory.py @ continuum 2.1.0 (fa2f7de)
// Real Milvus at MILVUS_URI (default http://localhost:19530); skipped when it is not reachable or
// @zilliz/milvus2-sdk-node is not installed (it is an optional peer and not a dev dependency here:
// its transitive dependencies need Node >= 25). Vectors are generated.
import { test } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect } from "vitest";

interface Milvus {
  listCollections(): Promise<{ data: { name: string }[] }>;
  createCollection(o: {
    collection_name: string;
    dimension: number;
    metric_type: string;
  }): Promise<unknown>;
  dropCollection(o: { collection_name: string }): Promise<unknown>;
  insert(o: { collection_name: string; data: object[] }): Promise<unknown>;
  flush(o: { collection_names: string[] }): Promise<unknown>;
  loadCollection(o: { collection_name: string }): Promise<unknown>;
  search(o: {
    collection_name: string;
    data: number[][];
    limit: number;
    output_fields: string[];
  }): Promise<{
    results: { id: string | number }[];
  }>;
}

const vector = fc.array(fc.float({ min: Math.fround(0.01), max: 1, noNaN: true }), {
  minLength: 4,
  maxLength: 4,
});

describe("TestMilvusIntegration", () => {
  test("test_milvus_is_healthy", async ({ realMilvus }) => {
    expect(await (realMilvus as unknown as Milvus).listCollections()).toBeDefined();
  });

  test("test_create_and_delete_collection", async ({ realMilvus, testId }) => {
    const m = realMilvus as unknown as Milvus;
    const name = `test_collection_${testId}`.replaceAll("-", "_");
    await m.createCollection({ collection_name: name, dimension: 4, metric_type: "COSINE" });
    try {
      expect((await m.listCollections()).data.map((c) => c.name)).toContain(name);
    } finally {
      await m.dropCollection({ collection_name: name });
    }
  });

  test("test_upsert_and_search_vectors", async ({ realMilvus, testId }) => {
    const m = realMilvus as unknown as Milvus;
    const name = `test_vectors_${testId}`.replaceAll("-", "_");
    await m.createCollection({ collection_name: name, dimension: 4, metric_type: "COSINE" });
    try {
      const [a, b] = fc.sample(fc.tuple(vector, vector), 1)[0] as [number[], number[]];
      await m.insert({
        collection_name: name,
        data: [
          { id: 1, vector: a, text: "hello" },
          { id: 2, vector: b, text: "world" },
        ],
      });
      await m.flush({ collection_names: [name] });
      await m.loadCollection({ collection_name: name });
      const res = await m.search({
        collection_name: name,
        data: [a],
        limit: 2,
        output_fields: ["text"],
      });
      expect(res.results).toHaveLength(2);
      expect(String(res.results[0]?.id)).toBe("1");
    } finally {
      await m.dropCollection({ collection_name: name });
    }
  });
});
