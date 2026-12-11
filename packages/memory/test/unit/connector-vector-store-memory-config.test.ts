// Ported from tests/unit/test_connector_vector_store.py @ continuum 2.1.0 (fa2f7de)
// TestMemoryConfigUsesConnector only (the rest is in packages/connectors): MemoryConfig takes its
// vector_store block from the connector, the single source of truth. Configs are generated.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { VectorStoreConnector } from "@shyftlabs/continuum-connectors/vector-store";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryConfig } from "../../src/index.js";
import { runs } from "./client-helpers.js";

const config = fc.record({
  vector_store_provider: fc.constantFrom("qdrant", "milvus" as const),
  qdrant_host: fc.constantFrom("localhost", "qdrant", "127.0.0.1"),
  qdrant_port: fc.integer({ min: 1, max: 65535 }),
  qdrant_api_key: fc.option(fc.stringMatching(/^[A-Za-z0-9]{24,32}$/)),
  milvus_host: fc.constantFrom("localhost", "milvus"),
  milvus_port: fc.integer({ min: 1, max: 65535 }),
  milvus_token: fc.option(fc.stringMatching(/^[A-Za-z0-9]{24,32}$/)),
  embedding_dims: fc.integer({ min: 1, max: 4096 }),
});

describe("TestMemoryConfigUsesConnector", () => {
  it("test_to_mem0_config_vector_block_comes_from_connector", () => {
    fc.assert(
      fc.property(config, (fields) => {
        const cfg = new MemoryConfig({
          enabled: true,
          milvus_uri: null,
          embedder_provider: "openai",
          history_db_path: join(tmpdir(), `continuum-vs-${process.pid}`, "h.db"),
          ...fields,
        });
        expect(cfg.to_mem0_config().vector_store).toEqual(
          new VectorStoreConnector(cfg).toMem0Block(),
        );
      }),
      runs,
    );
  });
});
