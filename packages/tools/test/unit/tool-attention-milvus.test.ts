// TS-only: the Milvus / transformers.js wiring of the tool-attention registry (spec 04 section 3
// item 11: the shared tool_attention_summaries collection) against fakes of both optional peers.

import { getSettings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  onnxModelId,
  ToolAttentionConfig,
  ToolSummaryRegistry,
} from "../../src/attention/index.js";

const fake = vi.hoisted(() => ({
  calls: [] as [string, unknown[]][],
  searchResults: [] as unknown[],
}));
const record =
  (name: string, ret: unknown = {}) =>
  async (...args: unknown[]) => {
    fake.calls.push([name, args]);
    return ret;
  };
vi.mock("@zilliz/milvus2-sdk-node", () => ({
  DataType: { VarChar: 21 },
  MilvusClient: function MilvusClient(args: unknown) {
    fake.calls.push(["MilvusClient", [args]]);
    return {
      hasCollection: record("hasCollection", { value: false }),
      createCollection: record("createCollection", { error_code: "Success" }),
      upsert: record("upsert"),
      query: record("query", { data: [] }),
      delete: record("delete"),
      search: async (...args: unknown[]) => {
        fake.calls.push(["search", args]);
        return { results: fake.searchResults };
      },
    };
  },
}));
vi.mock("@huggingface/transformers", () => ({
  pipeline: async (...args: unknown[]) => {
    fake.calls.push(["pipeline", args]);
    return async (texts: string[], opts: unknown) => {
      fake.calls.push(["extract", [texts, opts]]);
      return { tolist: () => texts.map(() => [1, 0]) };
    };
  },
}));
const call = (name: string) => fake.calls.find(([n]) => n === name)?.[1];
const tool = (name: string) => ({ type: "function", function: { name, description: "d" } });

describe("tool-attention registry wiring", () => {
  it("creates the shared collection and embeds with mean-pooled normalised fp32 vectors", async () => {
    fake.calls = [];
    const s = getSettings();
    const saved = { ...s };
    onTestFinished(() => void Object.assign(s, saved));
    Object.assign(s, {
      milvusUri: null,
      milvusHost: "localhost",
      milvusPort: 19530,
      milvusToken: null,
    });
    const registry = new ToolSummaryRegistry(new ToolAttentionConfig());
    await registry.initialize([tool("search"), tool("")]);
    expect(registry.ready).toBe(true);
    expect(call("MilvusClient")).toEqual([{ address: "http://localhost:19530", token: "" }]);
    expect(call("pipeline")).toEqual([
      "feature-extraction",
      "Xenova/all-MiniLM-L6-v2",
      { dtype: "fp32" },
    ]);
    expect(call("extract")).toEqual([["search: d."], { pooling: "mean", normalize: true }]);
    expect(call("createCollection")).toEqual([
      expect.objectContaining({
        collection_name: "tool_attention_summaries",
        dimension: 384,
        primary_field_name: "tool_name",
        id_type: 21,
        vector_field_name: "vector",
        metric_type: "COSINE",
        max_length: 256,
        auto_id: false,
      }),
    ]);
    // Nameless tools are not embedded.
    expect(call("upsert")).toEqual([
      {
        collection_name: "tool_attention_summaries",
        data: [{ tool_name: "search", vector: [1, 0], summary: "search: d." }],
      },
    ]);
  });

  it("search reads flat and per-vector nested results alike", async () => {
    const registry = new ToolSummaryRegistry(new ToolAttentionConfig());
    await registry.initialize([]);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.string()), fc.boolean(), async (names, nested) => {
        const hits = names.map((n, i) => ({ id: n, score: 1 - i / 100, tool_name: n }));
        fake.searchResults = nested ? [hits] : hits;
        expect(await registry.search("q", 5)).toEqual(names);
      }),
      { numRuns: 50 },
    );
  });

  it("maps sentence-transformers model ids onto transformers.js ones", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/), (m) => {
        expect(onnxModelId(m)).toBe(`Xenova/${m}`);
        expect(onnxModelId(`sentence-transformers/${m}`)).toBe(`Xenova/${m}`);
        expect(onnxModelId(`org/${m}`)).toBe(`org/${m}`);
      }),
    );
  });
});
