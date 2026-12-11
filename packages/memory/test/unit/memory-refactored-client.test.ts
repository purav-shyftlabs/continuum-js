// Ported from tests/unit/test_memory_refactored.py @ continuum 2.1.0 (fa2f7de)
// MemoryConfig, MemoryClient and integration sections (05-WP3); the scope, registry and type
// sections are in memory-refactored.test.ts. The `*_sync` cases call the async methods (spec 05 §4.1).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MemoryClient,
  MemoryConfig,
  MemoryIdentifierError,
  MemoryNotEnabledError,
} from "../../src/index.js";
import { anId, asProvider, makeClient, mockProvider, runs, text } from "./client-helpers.js";

const tmp = mkdtempSync(join(tmpdir(), "continuum-memcfg-"));
const historyDb = fc.stringMatching(/^[a-z]{1,8}$/).map((n) => join(tmp, n, "history.db"));
const collection = fc.stringMatching(/^[a-z][a-z0-9_]{0,15}$/);
const port = fc.integer({ min: 1, max: 65535 });
const dims = fc.integer({ min: 1, max: 4096 });
const openaiModel = fc.constantFrom("gpt-4o-mini", "gpt-4.1", "o3-mini", "chatgpt-4o", "o4-mini");
const embedModel = fc.constantFrom("text-embedding-3-small", "text-embedding-3-large", "ada-002");
const isolation = fc.constantFrom("shared", "user", "agent", "conversation" as const);
interface Block {
  provider: string;
  config: Record<string, string>;
}
interface Mem0Shape {
  version: string;
  llm: Block;
  embedder: Block;
  vector_store: Block;
  history_db_path: string;
}
const directRouting = () => overrideSettings({ smartGatewayUrl: null, smartGatewayApiKey: null });

describe("TestMemoryConfig", () => {
  it("test_default_config", () => {
    fc.assert(
      fc.property(fc.constantFrom("qdrant", "milvus" as const), isolation, (vs, iso) => {
        overrideSettings({ vectorStoreProvider: vs, memoryIsolation: iso });
        const config = new MemoryConfig({ enabled: false });
        expect(config.vector_store_provider).toBe(vs);
        expect(config.memory_isolation).toBe(iso);
      }),
      runs,
    );
  });

  it("test_is_configured_disabled", () => {
    fc.assert(
      fc.property(fc.constantFrom("qdrant", "milvus" as const), anId, (vs, host) => {
        const config = new MemoryConfig({
          enabled: false,
          vector_store_provider: vs,
          qdrant_host: host,
        });
        expect(config.is_configured()).toBe(false);
      }),
      runs,
    );
  });

  it("test_is_configured_missing_fields", () => {
    fc.assert(
      fc.property(openaiModel, embedModel, dims, (m, e, d) => {
        const config = new MemoryConfig({
          enabled: true,
          vector_store_provider: "qdrant",
          qdrant_host: "",
          memory_llm_model: m,
          embedder_model: e,
          embedding_dims: d,
        });
        expect(config.is_configured()).toBe(false);
      }),
      runs,
    );
  });

  it("test_is_configured_complete", () => {
    fc.assert(
      fc.property(anId, openaiModel, embedModel, dims, (host, m, e, d) => {
        const config = new MemoryConfig({
          enabled: true,
          vector_store_provider: "qdrant",
          qdrant_host: host,
          memory_llm_model: m,
          embedder_model: e,
          embedding_dims: d,
        });
        expect(config.is_configured()).toBe(true);
      }),
      runs,
    );
  });

  it("test_to_mem0_config", () => {
    directRouting();
    fc.assert(
      fc.property(
        port,
        collection,
        openaiModel,
        embedModel,
        dims,
        historyDb,
        (p, c, m, e, d, h) => {
          const config = new MemoryConfig({
            enabled: true,
            vector_store_provider: "qdrant",
            qdrant_host: "localhost",
            qdrant_port: p,
            qdrant_collection: c,
            memory_llm_model: m,
            memory_llm_temperature: 0.1,
            embedder_provider: "openai",
            embedder_model: e,
            embedding_dims: d,
            embedder_api_base: null,
            history_db_path: h,
          });
          const cfg = config.to_mem0_config() as unknown as Mem0Shape;
          expect(cfg.version).toBe("v1.1");
          expect(cfg.llm).toMatchObject({ provider: "openai", config: { model: m } });
          expect(cfg.embedder).toMatchObject({
            provider: "openai",
            config: { model: e, embedding_dims: d },
          });
          expect(cfg.vector_store).toMatchObject({
            provider: "qdrant",
            config: { host: "localhost", port: p, collection_name: c },
          });
          expect(cfg.history_db_path).toBe(h);
        },
      ),
      runs,
    );
  });

  it("test_is_configured_missing_fields_milvus", () => {
    fc.assert(
      fc.property(openaiModel, embedModel, dims, (m, e, d) => {
        const config = new MemoryConfig({
          enabled: true,
          vector_store_provider: "milvus",
          milvus_host: "",
          milvus_uri: null,
          memory_llm_model: m,
          embedder_model: e,
          embedding_dims: d,
        });
        expect(config.is_configured()).toBe(false);
      }),
      runs,
    );
  });

  it("test_is_configured_complete_milvus", () => {
    fc.assert(
      fc.property(anId, port, openaiModel, embedModel, dims, (host, p, m, e, d) => {
        const config = new MemoryConfig({
          enabled: true,
          vector_store_provider: "milvus",
          milvus_host: host,
          milvus_port: p,
          memory_llm_model: m,
          embedder_model: e,
          embedding_dims: d,
        });
        expect(config.is_configured()).toBe(true);
      }),
      runs,
    );
  });

  it("test_to_mem0_config_milvus", () => {
    directRouting();
    fc.assert(
      fc.property(
        port,
        collection,
        openaiModel,
        embedModel,
        dims,
        historyDb,
        (p, c, m, e, d, h) => {
          const config = new MemoryConfig({
            enabled: true,
            vector_store_provider: "milvus",
            milvus_host: "localhost",
            milvus_port: p,
            milvus_uri: null,
            milvus_collection: c,
            memory_llm_model: m,
            embedder_provider: "openai",
            embedder_model: e,
            embedding_dims: d,
            embedder_api_base: null,
            history_db_path: h,
          });
          const cfg = config.to_mem0_config() as unknown as Mem0Shape;
          expect(cfg.version).toBe("v1.1");
          expect(cfg.llm).toMatchObject({ provider: "openai", config: { model: m } });
          expect(cfg.embedder.config).toMatchObject({ model: e, embedding_dims: d });
          expect(cfg.vector_store).toEqual({
            provider: "milvus",
            config: {
              collection_name: c,
              embedding_model_dims: d,
              url: `http://localhost:${p}`,
              token: "",
            },
          });
        },
      ),
      runs,
    );
  });

  it("test_to_mem0_config_milvus_with_token", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9-]{24,40}$/), historyDb, (token, h) => {
        const config = new MemoryConfig({
          enabled: true,
          vector_store_provider: "milvus",
          milvus_host: "my-instance.zillizcloud.com",
          milvus_uri: null,
          milvus_token: token,
          history_db_path: h,
          embedder_provider: "openai",
        });
        const block = (config.to_mem0_config() as unknown as Mem0Shape).vector_store;
        expect(block.provider).toBe("milvus");
        expect(block.config.token).toBe(token);
      }),
      runs,
    );
  });

  it("test_to_mem0_config_gateway", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "gemini/gemini-2.5-flash",
          "gemini-2.0-flash",
          "claude-3-5-haiku",
          "llama3",
        ),
        fc.webUrl(),
        fc.stringMatching(/^[a-z0-9-]{8,20}$/),
        historyDb,
        (model, url, key, h) => {
          overrideSettings({ smartGatewayUrl: url, smartGatewayApiKey: key });
          const config = new MemoryConfig({
            enabled: true,
            vector_store_provider: "milvus",
            milvus_host: "localhost",
            milvus_uri: null,
            memory_llm_model: model,
            embedder_provider: "openai",
            history_db_path: h,
          });
          const llm = (config.to_mem0_config() as unknown as Mem0Shape).llm;
          expect(llm.provider).toBe("openai");
          expect(llm.config.model).toBe("openai/gpt-4o-mini"); // a deterministic OpenAI pin
          expect(llm.config.model?.startsWith("auto/")).toBe(false);
          expect(llm.config.openai_base_url).toBe(url);
          expect(llm.config.api_key).toBe(key);
        },
      ),
      runs,
    );
  });

  it("test_to_mem0_config_gateway_preserves_openai_family_model", () => {
    fc.assert(
      fc.property(openaiModel, fc.boolean(), historyDb, (model, prefixed, h) => {
        overrideSettings({
          smartGatewayUrl: "https://gw.example.test/v1",
          smartGatewayApiKey: "k",
        });
        const config = new MemoryConfig({
          enabled: true,
          vector_store_provider: "milvus",
          milvus_host: "localhost",
          milvus_uri: null,
          memory_llm_model: prefixed ? `openai/${model}` : model,
          embedder_provider: "openai",
          history_db_path: h,
        });
        const llm = (config.to_mem0_config() as unknown as Mem0Shape).llm;
        expect(llm.config.model).toBe(`openai/${model}`);
      }),
      runs,
    );
  });
});

describe("TestMemoryClient", () => {
  it("test_init_disabled", () => {
    const client = new MemoryClient({ config: new MemoryConfig({ enabled: false }) });
    expect(client.isEnabled).toBe(false);
    expect(client.provider).toBeNull();
  });

  it("test_init_with_provider", () => {
    const provider = asProvider(mockProvider());
    const client = new MemoryClient({ config: new MemoryConfig({ enabled: true }), provider });
    expect(client.isEnabled).toBe(true);
    expect(client.provider).toBe(provider);
  });

  it("test_ensure_enabled_raises", () => {
    const client = new MemoryClient({ config: new MemoryConfig({ enabled: false }) });
    expect(() => client._ensureEnabled()).toThrow(MemoryNotEnabledError);
  });

  it("test_build_scope_user_mode", () => {
    fc.assert(
      fc.property(anId, (userId) => {
        expect(makeClient("user")._buildScope({ userId }).userId).toBe(userId);
      }),
      runs,
    );
  });

  it("test_build_scope_missing_identifier", () => {
    expect(() => makeClient("user")._buildScope()).toThrow(MemoryIdentifierError);
  });

  it("test_add", async () => {
    await fc.assert(
      fc.asyncProperty(text, anId, (message, userId) =>
        makeClient("user")
          .add(message, { userId, metadata: { category: "test" } })
          .then((result) => {
            expect(result.message).toBe("Added");
            expect(result.results).toHaveLength(1);
          }),
      ),
      runs,
    );
  });

  it("test_search", async () => {
    await fc.assert(
      fc.asyncProperty(text, anId, fc.integer({ min: 1, max: 50 }), async (q, userId, limit) => {
        const provider = mockProvider();
        const result = await makeClient("user", provider).search(q, { userId, limit });
        expect(result.totalResults).toBe(1);
        expect(result.results[0]?.memory).toBe("Test");
        expect(provider.search.mock.calls[0]?.[1]).toMatchObject({ userId, limit });
      }),
      runs,
    );
  });

  it("test_get", async () => {
    const result = await makeClient().get("test-1");
    expect(result).not.toBeNull();
    expect(result?.id).toBe("m-1");
  });

  it("test_delete", async () => {
    await fc.assert(
      fc.asyncProperty(anId, async (id) => {
        const provider = mockProvider();
        expect(await makeClient("user", provider).delete(id)).toBe(true);
        expect(provider.delete).toHaveBeenCalledWith(id);
      }),
      runs,
    );
  });

  it("test_update", async () => {
    await fc.assert(
      fc.asyncProperty(anId, text, async (id, data) => {
        const provider = mockProvider();
        await makeClient("user", provider).update(id, data);
        expect(provider.update.mock.calls[0]?.slice(0, 2)).toEqual([id, data]);
      }),
      runs,
    );
  });

  it("test_context_manager", async () => {
    const provider = mockProvider();
    provider.close.mockImplementation(async () => {
      provider.isInitialized = false;
    });
    {
      await using client = makeClient("user", provider);
      expect(client.isEnabled).toBe(true);
    }
    expect(provider.isInitialized).toBe(false);
  });

  it("test_sync_search", async () => {
    await fc.assert(
      fc.asyncProperty(text, anId, async (q, userId) => {
        const result = await makeClient().search(q, { userId });
        expect(result.totalResults).toBe(1);
      }),
      runs,
    );
  });

  it("test_sync_add", async () => {
    await fc.assert(
      fc.asyncProperty(text, anId, async (message, userId) => {
        expect((await makeClient().add(message, { userId })).message).toBe("Added");
      }),
      runs,
    );
  });
});

describe("TestIntegration", () => {
  it("test_full_workflow", async () => {
    await fc.assert(
      fc.asyncProperty(anId, text, text, async (userId, fact, edit) => {
        const provider = mockProvider();
        provider.update.mockImplementation(async (id: string, data: string) => ({
          id,
          memory: data,
        }));
        await using client = makeClient("user", provider);
        expect(
          (await client.add(fact, { userId, metadata: { category: "preferences" } })).message,
        ).toBe("Added");
        expect(
          (await client.search(fact, { userId, limit: 5 })).totalResults,
        ).toBeGreaterThanOrEqual(1);
        expect(await client.get("m-1")).not.toBeNull();
        expect((await client.update("m-1", edit)).memory).toBe(edit);
        expect(await client.delete("m-1")).toBe(true);
      }),
      runs,
    );
  });

  it("test_isolation_modes", () => {
    fc.assert(
      fc.property(isolation, anId, (mode, id) => {
        const ids = {
          user: { userId: id },
          agent: { agentId: id },
          conversation: { conversationId: id },
        };
        const scope = makeClient(mode)._buildScope(mode === "shared" ? {} : ids[mode]);
        const identifiers = scope.toIdentifiers();
        if (mode === "shared") expect(identifiers.agent_id).toBe("shared");
        else expect(identifiers).toEqual({ [`${mode}_id`]: id });
      }),
      runs,
    );
  });
});
