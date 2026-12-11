// Ported from tests/unit/test_connector_vector_store.py @ continuum 2.1.0 (fa2f7de)
// MemoryConfig (05-WP3) depends on this package, so configs are plain VectorStoreSettings objects
// over the Python MemoryConfig defaults. TestMilvusTokenSurvivesMem0Revalidation (mem0's pydantic
// model) and TestMemoryConfigUsesConnector (05-WP3) are mapped in parity-exceptions.yaml.
import { InsecureConfigurationError } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ConnectionMode } from "../../src/base.js";
import { VectorStoreConnector, type VectorStoreSettings } from "../../src/vector-store.js";

const milvusSeen: { uri?: string; token?: string } = {};
vi.mock("@zilliz/milvus2-sdk-node", () => ({
  MilvusClient: class {
    constructor({ address, token }: { address: string; token: string }) {
      milvusSeen.uri = address;
      milvusSeen.token = token;
    }
  },
}));

// The Python MemoryConfig defaults with no environment.
const DEFAULTS: VectorStoreSettings = {
  enabled: true,
  vector_store_provider: "milvus",
  qdrant_host: "localhost",
  qdrant_port: 6333,
  qdrant_api_key: null,
  qdrant_collection: "orchestrator_memories",
  milvus_host: "localhost",
  milvus_port: 19530,
  milvus_uri: null,
  milvus_token: null,
  milvus_collection: "orchestrator_memories",
  embedding_dims: 1536,
};
const make = (kw: Partial<VectorStoreSettings>): VectorStoreConnector =>
  new VectorStoreConnector({ ...DEFAULTS, ...kw });

const ZILLIZ = "https://in03-abc.serverless.gcp-us-west1.cloud.zilliz.com";
const STRONG = fc.stringMatching(/^[A-Za-z0-9]{12,32}$/);
const remoteHost = fc.domain().filter((h) => !VectorStoreConnector.LOCAL_HOSTS.has(h));
const secure = (): void => {
  vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "");
};

describe("TestFailClosedCredentialRemoteOnly", () => {
  it("test_remote_qdrant_without_key_refuses", () => {
    secure();
    fc.assert(
      fc.property(remoteHost, (host) => {
        const c = make({ vector_store_provider: "qdrant", qdrant_host: host });
        expect(c.mode).toBe(ConnectionMode.CUSTOM);
        expect(() => c.toMem0Block()).toThrow(InsecureConfigurationError);
        expect(() => c.toMem0Block()).toThrow(/QDRANT_API_KEY/);
      }),
      { numRuns: 20 },
    );
  });

  it("test_remote_milvus_without_token_refuses", () => {
    secure();
    fc.assert(
      fc.property(remoteHost, (host) => {
        const c = make({ vector_store_provider: "milvus", milvus_host: host, milvus_token: null });
        expect(c.mode).toBe(ConnectionMode.CUSTOM);
        expect(() => c.toMem0Block()).toThrow(/MILVUS_TOKEN/);
      }),
      { numRuns: 20 },
    );
  });

  it("test_local_qdrant_without_key_is_allowed", () => {
    secure();
    for (const host of VectorStoreConnector.LOCAL_HOSTS) {
      const c = make({ vector_store_provider: "qdrant", qdrant_host: host });
      expect(c.mode).toBe(ConnectionMode.LOCAL_DOCKER);
      expect(c.toMem0Block().provider).toBe("qdrant");
    }
  });

  it("test_remote_qdrant_with_key_is_allowed", () => {
    secure();
    fc.assert(
      fc.property(remoteHost, STRONG, (host, key) => {
        const c = make({ vector_store_provider: "qdrant", qdrant_host: host, qdrant_api_key: key });
        const block = c.toMem0Block();
        expect(block.provider === "qdrant" && block.config.api_key).toBe(key);
      }),
      { numRuns: 20 },
    );
  });

  it("test_escape_hatch_allows_remote_without_token", () => {
    vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "1");
    const c = make({ vector_store_provider: "qdrant", qdrant_host: "q.internal.example" });
    expect(c.toMem0Block().provider).toBe("qdrant");
  });
});

describe("TestModeInference", () => {
  it("test_milvus_local_is_local_docker", () => {
    for (const host of VectorStoreConnector.LOCAL_HOSTS) {
      const c = make({ vector_store_provider: "milvus", milvus_host: host, milvus_token: null });
      expect(c.mode).toBe(ConnectionMode.LOCAL_DOCKER);
    }
  });

  it("test_milvus_token_is_cloud", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.constant("localhost")), STRONG, (host, tok) => {
        const c = make({ vector_store_provider: "milvus", milvus_host: host, milvus_token: tok });
        expect(c.mode).toBe(ConnectionMode.CLOUD);
      }),
      { numRuns: 20 },
    );
  });

  it("test_qdrant_api_key_is_cloud", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.constant("localhost")), STRONG, (host, key) => {
        const c = make({ vector_store_provider: "qdrant", qdrant_host: host, qdrant_api_key: key });
        expect(c.mode).toBe(ConnectionMode.CLOUD);
      }),
      { numRuns: 20 },
    );
  });

  it("test_qdrant_local_is_local_docker", () => {
    const c = make({ vector_store_provider: "qdrant", qdrant_host: "localhost" });
    expect(c.mode).toBe(ConnectionMode.LOCAL_DOCKER);
  });

  it("test_qdrant_remote_without_key_is_custom", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.ipV4()), (host) => {
        expect(make({ vector_store_provider: "qdrant", qdrant_host: host }).mode).toBe(
          ConnectionMode.CUSTOM,
        );
      }),
      { numRuns: 20 },
    );
  });

  it("test_disabled_is_disabled", () => {
    for (const p of ["qdrant", "milvus"] as const) {
      expect(make({ enabled: false, vector_store_provider: p }).mode).toBe(ConnectionMode.DISABLED);
    }
  });
});

describe("TestMem0Block", () => {
  const ports = fc.integer({ min: 1, max: 65535 });
  const dims = fc.integer({ min: 1, max: 4096 });
  const coll = fc.stringMatching(/^[a-z_]{1,16}$/);

  it("test_qdrant_block", () => {
    fc.assert(
      fc.property(ports, coll, dims, (port, collection, d) => {
        const block = make({
          vector_store_provider: "qdrant",
          qdrant_host: "localhost",
          qdrant_port: port,
          qdrant_collection: collection,
          embedding_dims: d,
        }).toMem0Block();
        // Key order is part of the wire shape; api_key is omitted when unset.
        expect(JSON.stringify(block)).toBe(
          JSON.stringify({
            provider: "qdrant",
            config: {
              host: "localhost",
              port,
              collection_name: collection,
              embedding_model_dims: d,
            },
          }),
        );
      }),
      { numRuns: 30 },
    );
  });

  it("test_qdrant_block_includes_api_key_when_set", () => {
    fc.assert(
      fc.property(STRONG, (key) => {
        const block = make({
          vector_store_provider: "qdrant",
          qdrant_host: "q.cloud",
          qdrant_api_key: key,
        }).toMem0Block();
        expect(Object.entries(block.config).at(-1)).toEqual(["api_key", key]);
      }),
      { numRuns: 20 },
    );
  });

  it("test_milvus_block", () => {
    fc.assert(
      fc.property(ports, coll, dims, (port, collection, d) => {
        const block = make({
          vector_store_provider: "milvus",
          milvus_host: "localhost",
          milvus_port: port,
          milvus_collection: collection,
          embedding_dims: d,
          milvus_token: null,
        }).toMem0Block();
        // An unset token is sent as "" and never omitted (mem0 re-validates `token: str`).
        expect(JSON.stringify(block)).toBe(
          JSON.stringify({
            provider: "milvus",
            config: {
              collection_name: collection,
              embedding_model_dims: d,
              url: `http://localhost:${port}`,
              token: "",
            },
          }),
        );
      }),
      { numRuns: 30 },
    );
  });

  it("test_milvus_block_includes_token_when_set", () => {
    fc.assert(
      fc.property(STRONG, (tok) => {
        const block = make({
          vector_store_provider: "milvus",
          milvus_host: "zilliz",
          milvus_token: tok,
        }).toMem0Block();
        expect(block.provider === "milvus" && block.config.token).toBe(tok);
      }),
      { numRuns: 20 },
    );
  });

  it("test_milvus_empty_token_is_not_dropped", () => {
    const block = make({
      vector_store_provider: "milvus",
      milvus_host: "localhost",
      milvus_token: "",
    }).toMem0Block();
    expect(block.config).toHaveProperty("token", "");
  });
});

describe("TestMilvusUri", () => {
  it("test_host_port_used_when_uri_unset", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 65535 }), (port) => {
        const c = make({
          vector_store_provider: "milvus",
          milvus_host: "localhost",
          milvus_port: port,
        });
        expect(c.milvusUri()).toBe(`http://localhost:${port}`);
      }),
      { numRuns: 20 },
    );
  });

  it("test_uri_overrides_host_and_port", () => {
    fc.assert(
      fc.property(fc.webUrl(), STRONG, (uri, tok) => {
        const c = make({ vector_store_provider: "milvus", milvus_uri: uri, milvus_token: tok });
        expect(c.milvusUri()).toBe(uri);
        const block = c.toMem0Block();
        expect(block.provider === "milvus" && block.config.url).toBe(uri);
      }),
      { numRuns: 20 },
    );
  });

  it("test_uri_drives_health_probe_client", async () => {
    // connect() must use the same URI, or aping() reports a healthy Zilliz endpoint as down.
    const c = make({ vector_store_provider: "milvus", milvus_uri: ZILLIZ, milvus_token: "zztok" });
    await c.connect();
    expect(milvusSeen).toEqual({ uri: ZILLIZ, token: "zztok" });
  });

  it("test_scheme_in_host_is_honored_not_mangled", () => {
    const c = make({ vector_store_provider: "milvus", milvus_host: ZILLIZ, milvus_token: "zztok" });
    expect(c.milvusUri()).toBe(ZILLIZ);
  });

  it("test_remote_uri_without_token_still_refuses", () => {
    // Mode comes from the URI's host, not the default milvus_host "localhost".
    secure();
    fc.assert(
      fc.property(remoteHost, (host) => {
        const c = make({
          vector_store_provider: "milvus",
          milvus_uri: `https://${host}`,
          milvus_token: null,
        });
        expect(c.mode).toBe(ConnectionMode.CUSTOM);
        expect(() => c.toMem0Block()).toThrow(/MILVUS_TOKEN/);
      }),
      { numRuns: 20 },
    );
  });

  it("test_local_uri_stays_exempt", () => {
    secure();
    for (const uri of ["http://localhost:19530", "http://[::1]:19530", "http://MILVUS:1"]) {
      const c = make({ vector_store_provider: "milvus", milvus_uri: uri, milvus_token: null });
      expect(c.mode).toBe(ConnectionMode.LOCAL_DOCKER);
      const block = c.toMem0Block();
      expect(block.provider === "milvus" && block.config.url).toBe(uri);
    }
  });

  it("test_describe_reports_effective_uri", () => {
    const c = make({
      vector_store_provider: "milvus",
      milvus_uri: ZILLIZ,
      milvus_token: "zztoksecret",
    });
    const d = c.describe();
    expect(d.uri).toBe(ZILLIZ);
    expect(JSON.stringify(d)).not.toContain("zztoksecret");
  });
});

describe("TestDescribeMasksSecrets", () => {
  const secret = fc.stringMatching(/^[A-Za-z0-9]{5,32}$/);

  it("test_qdrant_api_key_masked", () => {
    fc.assert(
      fc.property(secret, (key) => {
        const d = make({
          vector_store_provider: "qdrant",
          qdrant_host: "q.cloud",
          qdrant_api_key: key,
        }).describe();
        expect(JSON.stringify(d)).not.toContain(key);
        expect(d.api_key).toBe(`****${key.slice(-4)}`);
      }),
      { numRuns: 30 },
    );
  });

  it("test_milvus_token_masked", () => {
    fc.assert(
      fc.property(secret, (tok) => {
        const d = make({
          vector_store_provider: "milvus",
          milvus_host: "z",
          milvus_token: tok,
        }).describe();
        expect(JSON.stringify(d)).not.toContain(tok);
        expect(d.token).toBe(`****${tok.slice(-4)}`);
      }),
      { numRuns: 30 },
    );
  });
});

describe("TestApingIsQuiet", () => {
  it("test_qdrant_aping_true", async () => {
    const c = make({ vector_store_provider: "qdrant", qdrant_host: "localhost" });
    const client = { getCollections: vi.fn(async () => []), closeConnection: vi.fn() };
    vi.spyOn(c, "connect").mockResolvedValue(client);
    expect(await c.aping()).toBe(true);
    expect(client.getCollections).toHaveBeenCalledOnce();
    expect(client.closeConnection).toHaveBeenCalledOnce(); // closed in finally
  });

  it("test_aping_false_when_unreachable", async () => {
    const c = make({ vector_store_provider: "qdrant", qdrant_host: "localhost" });
    vi.spyOn(c, "connect").mockRejectedValue(new Error("down"));
    expect(await c.aping()).toBe(false);
  });
});

// TS-only regression: the Milvus host comes from urlparse, not WHATWG URL ("\" is not a path
// separator, "127.1" is not rewritten), so these remote URIs stay CUSTOM and need a token.
// Full differential cases: conformance/fixtures/connectors/milvus-mode.json.
describe("MilvusUriUrlparseHost", () => {
  it("backslash_userinfo_names_the_remote_host", () => {
    secure();
    const local = fc
      .constantFrom(...VectorStoreConnector.LOCAL_HOSTS)
      .filter((h) => !h.includes(":"));
    fc.assert(
      fc.property(local, remoteHost, fc.integer({ min: 1, max: 65535 }), (lh, host, port) => {
        const c = make({ milvus_uri: `http://${lh}\\@${host}:${port}`, milvus_token: null });
        expect(c.milvusEffectiveHost()).toBe(host.toLowerCase());
        expect(c.mode).toBe(ConnectionMode.CUSTOM);
        expect(() => c.toMem0Block()).toThrow(InsecureConfigurationError);
      }),
      { numRuns: 30 },
    );
  });

  it("short_and_hex_loopback_forms_are_not_local", () => {
    secure();
    for (const host of ["127.1", "0x7f000001", "2130706433"]) {
      const c = make({ milvus_uri: `http://${host}:19530`, milvus_token: null });
      expect(c.mode).toBe(ConnectionMode.CUSTOM);
      expect(() => c.toMem0Block()).toThrow(InsecureConfigurationError);
    }
  });
});
