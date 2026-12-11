// Ported from tests/unit/tools/test_tool_attention.py @ continuum 2.1.0 (fa2f7de)
// TestToolSummaryRegistry and TestToolSummaryRegistryPruning; the rest of the file is in
// tool-attention.test.ts. The fake pymilvus / sentence_transformers modules become vi.mock of the
// optional peers.
import { getSettings } from "@shyftlabs/continuum-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ToolAttentionConfig,
  type ToolAttentionConfigInit,
  ToolSummaryRegistry,
} from "../../src/attention/index.js";

const fake = vi.hoisted(() => ({
  client: null as FakeClient | null,
  clientError: null as Error | null,
  vectors: [] as number[][],
  clientArgs: [] as unknown[],
}));
vi.mock("@zilliz/milvus2-sdk-node", () => ({
  DataType: { VarChar: 21 },
  MilvusClient: function MilvusClient(this: unknown, args: unknown) {
    fake.clientArgs.push(args);
    if (fake.clientError) throw fake.clientError;
    return fake.client;
  },
}));
vi.mock("@huggingface/transformers", () => ({
  pipeline: async () => async () => ({ tolist: () => fake.vectors }),
}));

type Dict = Record<string, unknown>;
type FakeClient = Record<
  "hasCollection" | "createCollection" | "upsert" | "query" | "delete" | "search",
  ReturnType<typeof vi.fn>
>;
const makeDictTool = (name: string, desc = "", props: Dict = {}): Dict => ({
  type: "function",
  function: { name, description: desc, parameters: { type: "object", properties: props } },
});
/** A fake MilvusClient: every method resolves (search hits / query rows are set per test). */
function fakeClient(over: Dict = {}): FakeClient {
  return {
    hasCollection: vi.fn(async () => ({ value: false })),
    createCollection: vi.fn(async () => ({ error_code: "Success" })),
    upsert: vi.fn(async () => ({ status: { error_code: "Success" } })),
    query: vi.fn(async () => ({ data: [] })),
    delete: vi.fn(async () => ({})),
    search: vi.fn(async () => ({ results: [] })),
    ...over,
  } as FakeClient;
}
const encoder = vi.fn(async (texts: string[]) => texts.map(() => new Array(384).fill(0.1)));

let saved: Dict;
beforeEach(() => {
  const s = getSettings();
  saved = { milvusHost: s.milvusHost, milvusPort: s.milvusPort, milvusToken: s.milvusToken };
  Object.assign(s, { milvusHost: "localhost", milvusPort: 19530, milvusToken: null });
  fake.client = null;
  fake.clientError = null;
  fake.clientArgs = [];
});
afterEach(() => {
  Object.assign(getSettings(), saved);
});

const makeRegistry = (init: ToolAttentionConfigInit = {}) =>
  new ToolSummaryRegistry(new ToolAttentionConfig(init));
function readyRegistry(client: FakeClient, init = {}) {
  const registry = makeRegistry(init);
  registry._ready = true;
  registry._client = client as never;
  registry._encoder = encoder;
  return registry;
}

describe("TestToolSummaryRegistry", () => {
  it("test_initialize_creates_collection_and_upserts", async () => {
    const registry = makeRegistry();
    fake.client = fakeClient();
    fake.vectors = [new Array(384).fill(0.1), new Array(384).fill(0.2)];
    await registry.initialize([makeDictTool("search", "Search"), makeDictTool("buy", "Buy")]);
    expect(registry.ready).toBe(true);
    expect(fake.client.createCollection).toHaveBeenCalledTimes(1);
    expect(fake.client.upsert).toHaveBeenCalledTimes(1);
  });

  it("test_initialize_skips_create_if_collection_exists", async () => {
    const registry = makeRegistry();
    fake.client = fakeClient({ hasCollection: vi.fn(async () => ({ value: true })) });
    fake.vectors = [new Array(384).fill(0.1)];
    await registry.initialize([makeDictTool("search", "Search")]);
    expect(fake.client.createCollection).not.toHaveBeenCalled();
    expect(registry.ready).toBe(true);
  });

  it("test_initialize_failure_leaves_registry_not_ready", async () => {
    const registry = makeRegistry();
    fake.clientError = new Error("conn refused");
    await registry.initialize([makeDictTool("x", "x")]);
    expect(registry.ready).toBe(false);
  });

  it("test_search_returns_empty_when_not_ready", async () => {
    expect(await makeRegistry().search("find dog food", 3)).toEqual([]);
  });

  it("test_search_returns_tool_names", async () => {
    const client = fakeClient({
      search: vi.fn(async () => ({
        results: [{ tool_name: "search_products" }, { tool_name: "add_to_cart" }],
      })),
    });
    const result = await readyRegistry(client).search("find dog food", 2);
    expect(result).toEqual(["search_products", "add_to_cart"]);
  });

  it("test_search_returns_empty_on_milvus_error", async () => {
    const client = fakeClient({
      search: vi.fn(async () => Promise.reject(new Error("milvus down"))),
    });
    expect(await readyRegistry(client).search("find dog food", 2)).toEqual([]);
  });

  it("test_refresh_calls_upsert_when_ready", async () => {
    const client = fakeClient();
    await readyRegistry(client).refresh([makeDictTool("search", "Search")]);
    expect(client.upsert).toHaveBeenCalledTimes(1);
  });

  it("test_refresh_is_noop_when_not_ready", async () => {
    const registry = makeRegistry();
    const client = fakeClient();
    registry._client = client as never;
    await registry.refresh([makeDictTool("search", "Search")]);
    expect(client.upsert).not.toHaveBeenCalled();
  });

  it("test_refresh_is_noop_for_empty_list", async () => {
    const client = fakeClient();
    await readyRegistry(client).refresh([]);
    expect(client.upsert).not.toHaveBeenCalled();
  });
});

describe("TestToolSummaryRegistryPruning", () => {
  const withRows = (existing: string[]) =>
    fakeClient({ query: vi.fn(async () => ({ data: existing.map((n) => ({ tool_name: n })) })) });

  it("test_upsert_deletes_tool_names_no_longer_present", async () => {
    const client = withRows(["search_products", "get_product", "shop__search_products"]);
    await readyRegistry(client).refresh([makeDictTool("shop__search_products", "Search")]);
    expect(client.delete).toHaveBeenCalledTimes(1);
    expect([...(client.delete.mock.calls[0]?.[0].ids ?? [])].sort()).toEqual([
      "get_product",
      "search_products",
    ]);
  });

  it("test_upsert_does_not_delete_when_nothing_is_stale", async () => {
    const client = withRows(["shop__search_products"]);
    await readyRegistry(client).refresh([makeDictTool("shop__search_products", "Search")]);
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("test_prune_failure_does_not_lose_the_upsert", async () => {
    const client = withRows(["stale"]);
    client.query.mockRejectedValue(new Error("query unsupported"));
    await readyRegistry(client).refresh([makeDictTool("shop__search_products", "Search")]);
    expect(client.upsert).toHaveBeenCalledTimes(1);
  });

  it("test_prune_is_scoped_to_the_configured_collection", async () => {
    const client = withRows(["stale"]);
    await readyRegistry(client, { collectionName: "custom_tools" }).refresh([
      makeDictTool("live", "Live"),
    ]);
    expect(client.query.mock.calls[0]?.[0].collection_name).toBe("custom_tools");
    expect(client.delete.mock.calls[0]?.[0].collection_name).toBe("custom_tools");
  });
});
