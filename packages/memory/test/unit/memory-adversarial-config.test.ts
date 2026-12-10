// Ported from tests/unit/test_memory_adversarial.py @ continuum 2.1.0 (fa2f7de)
// MemoryConfig boundary section (05-WP3); the client sections are in memory-adversarial-client.test.ts
// and memory-adversarial-load.test.ts. Inputs are generated.
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryConfig, MemoryConfigurationError } from "../../src/index.js";
import { runs } from "./client-helpers.js";

const historyDb = (name: string) => join(tmpdir(), `continuum-adv-${process.pid}`, name);

describe("TestConfigBoundaries", () => {
  const base = {
    enabled: true,
    memory_llm_model: "gpt-4o-mini",
    embedder_model: "text-embedding-3-small",
    embedder_provider: "openai",
    embedder_api_base: null,
  };

  it("test_embedding_dims_zero_marks_not_configured", () => {
    fc.assert(
      fc.property(fc.integer({ min: -4096, max: 0 }), (d) => {
        const config = new MemoryConfig({ ...base, qdrant_host: "localhost", embedding_dims: d });
        expect(config.is_configured()).toBe(false);
      }),
      runs,
    );
  });

  it("test_missing_qdrant_host_marks_not_configured", () => {
    const config = new MemoryConfig({ ...base, vector_store_provider: "qdrant", qdrant_host: "" });
    expect(config.is_configured()).toBe(false);
  });

  it("test_missing_milvus_host_marks_not_configured", () => {
    const config = new MemoryConfig({
      ...base,
      vector_store_provider: "milvus",
      milvus_host: "",
      milvus_uri: null,
    });
    expect(config.is_configured()).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "test_history_db_path_nonexistent_docker_falls_back_to_temp_dir",
    () => {
      fc.assert(
        fc.property(fc.stringMatching(/^[a-z]{1,8}\.db$/), (name) => {
          const config = new MemoryConfig({
            ...base,
            vector_store_provider: "qdrant",
            qdrant_host: "localhost",
            history_db_path: `/nonexistent/${name}`,
          });
          const resolved = config.to_mem0_config().history_db_path as string;
          expect(resolved.startsWith("/nonexistent")).toBe(false);
          expect(resolved.startsWith(tmpdir())).toBe(true);
          expect(resolved).toContain(`continuum-${process.getuid?.()}`);
        }),
        { numRuns: 5 },
      );
    },
  );

  it("test_unsupported_embedder_provider_raises", () => {
    fc.assert(
      fc.property(
        // Prototype keys too: a lookup table must not answer for "constructor".
        fc.oneof(fc.stringMatching(/^[a-z_]{1,16}$/), fc.constantFrom("__proto__", "constructor")),
        (provider) => {
          fc.pre(
            ![
              "openai",
              "azure_openai",
              "azure",
              "huggingface",
              "hugging_face",
              "hf",
              "ollama",
              "gemini",
              "vertexai",
              "vertex_ai",
              "cohere",
            ].includes(provider),
          );
          const config = new MemoryConfig({
            ...base,
            qdrant_host: "localhost",
            vector_store_provider: "qdrant",
            embedder_provider: provider,
            history_db_path: historyDb("test.db"),
          });
          expect(() => config.to_mem0_config()).toThrow(MemoryConfigurationError);
        },
      ),
      runs,
    );
  });

  it("test_milvus_config_includes_correct_url_format", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9-]{2,12}$/),
        fc.integer({ min: 1, max: 65535 }),
        (host, port) => {
          const config = new MemoryConfig({
            ...base,
            vector_store_provider: "milvus",
            milvus_host: host,
            milvus_port: port,
            milvus_uri: null,
            milvus_token: "test-token-0123456789abcdef", // remote host: token required (F8/D4)
            history_db_path: historyDb("test.db"),
          });
          const block = config.to_mem0_config().vector_store as { config: { url: string } };
          expect(block.config.url).toBe(`http://${host}:${port}`);
        },
      ),
      runs,
    );
  });

  it("test_qdrant_api_key_included_when_set", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{24,40}$/), (key) => {
        const config = new MemoryConfig({
          ...base,
          vector_store_provider: "qdrant",
          qdrant_host: "cloud.qdrant.io",
          qdrant_api_key: key,
          history_db_path: historyDb("test.db"),
        });
        const block = config.to_mem0_config().vector_store as { config: Record<string, unknown> };
        expect(block.config.api_key).toBe(key);
      }),
      runs,
    );
  });

  it("test_qdrant_api_key_absent_when_not_set", () => {
    const config = new MemoryConfig({
      ...base,
      vector_store_provider: "qdrant",
      qdrant_host: "localhost",
      qdrant_api_key: null,
      history_db_path: historyDb("test.db"),
    });
    const block = config.to_mem0_config().vector_store as { config: Record<string, unknown> };
    expect("api_key" in block.config).toBe(false);
  });
});
