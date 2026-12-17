// Port of continuum/connectors/vector_store.py: single source of truth for the Milvus/Qdrant
// connection (params, mode, auth).
//
// A "library owns the client" connector: mem0 builds the live vector-store client from a config dict,
// so this connector produces the mem0 `vector_store` block (`toMem0Block`) and exposes a standalone
// health-probe client through connect() / aping().
import {
  enforceCredential,
  getLogger,
  getSettings,
  maskValue,
  pyStr,
  resolveMilvusUri,
} from "@shyftlabs/continuum-core";
import { BaseConnector, ConnectionMode, type ConnectorDescription } from "./base.js";
import { urlparseHostname } from "./py-urlparse.js";

const logger = getLogger("continuum.connectors.vector_store");

// Loaded by a non-literal specifier: the optional peer is not a dev dependency (its transitive
// dependencies require Node >= 25), so tsc must not try to resolve it.
// webpackIgnore (Turbopack honors it too): a bundler fails the app's build when an optional peer it
// sees is not installed; Node still resolves it at run time.
const MILVUS_SDK: string = "@zilliz/milvus2-sdk-node";

/** The connection fields the connector reads; the memory group's `MemoryConfig` satisfies it. */
export interface VectorStoreSettings {
  enabled: boolean;
  vector_store_provider: "qdrant" | "milvus";
  qdrant_host: string;
  qdrant_port: number;
  qdrant_api_key: string | null;
  qdrant_collection: string;
  milvus_host: string;
  milvus_port: number;
  milvus_uri: string | null;
  milvus_token: string | null;
  milvus_collection: string;
  embedding_dims: number;
}

/**
 * The `MemoryConfig()` defaults, read from the global settings per call. Stands in for the memory
 * group's `MemoryConfig` (05-WP3), which depends on this package.
 */
export function defaultVectorStoreSettings(): VectorStoreSettings {
  const s = getSettings();
  return {
    enabled: s.memoryEnabled,
    vector_store_provider: s.vectorStoreProvider,
    qdrant_host: s.qdrantHost,
    qdrant_port: s.qdrantPort,
    qdrant_api_key: s.qdrantApiKey,
    qdrant_collection: s.qdrantCollection,
    milvus_host: s.milvusHost,
    milvus_port: s.milvusPort,
    milvus_uri: s.milvusUri,
    milvus_token: s.milvusToken,
    milvus_collection: s.milvusCollection,
    embedding_dims: s.embeddingDims,
  };
}

/** The mem0 (Python) `vector_store` block: snake_case, key order as in Python. */
export type Mem0VectorStoreBlock =
  | {
      provider: "milvus";
      config: { collection_name: string; embedding_model_dims: number; url: string; token: string };
    }
  | {
      provider: "qdrant";
      config: {
        host: string;
        port: number;
        collection_name: string;
        embedding_model_dims: number;
        api_key?: string;
      };
    };

/** The same block for the `mem0ai` npm package (camelCase). */
export type Mem0JsVectorStoreBlock =
  | {
      provider: "milvus";
      config: { collectionName: string; embeddingModelDims: number; url: string; token: string };
    }
  | {
      provider: "qdrant";
      config: {
        host: string;
        port: number;
        collectionName: string;
        embeddingModelDims: number;
        apiKey?: string;
      };
    };

/** The probe-client calls aping makes (Milvus `listCollections`, Qdrant `getCollections`). */
export interface VectorStoreProbeClient {
  listCollections?(): unknown;
  getCollections?(): unknown;
  closeConnection?(): unknown;
}

/** Connector for the long-term-memory vector store (Milvus or Qdrant). */
export class VectorStoreConnector extends BaseConnector<VectorStoreProbeClient> {
  override readonly name: string = "vector_store";

  /** Hosts treated as a local Docker deployment. */
  static readonly LOCAL_HOSTS: ReadonlySet<string> = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "milvus",
    "qdrant",
  ]);

  private readonly config: VectorStoreSettings;

  constructor(config?: VectorStoreSettings | null) {
    super();
    this.config = config ?? defaultVectorStoreSettings();
  }

  /** The active vector store provider: 'milvus' or 'qdrant'. */
  get provider(): string {
    return this.config.vector_store_provider;
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  isConfigured(): boolean {
    if (this.provider === "milvus")
      return Boolean(this.config.milvus_uri || this.config.milvus_host);
    return Boolean(this.config.qdrant_host);
  }

  /** The effective Milvus endpoint: MILVUS_URI when set, else host:port. */
  milvusUri(): string {
    return resolveMilvusUri(
      this.config.milvus_uri,
      this.config.milvus_host,
      this.config.milvus_port,
    );
  }

  /**
   * Hostname of the effective Milvus endpoint, from the resolved URI (not `milvus_host`), so a remote
   * MILVUS_URI is never classified by the default "localhost" and skips the credential check.
   */
  milvusEffectiveHost(): string {
    return urlparseHostname(this.milvusUri()) || this.config.milvus_host;
  }

  get mode(): ConnectionMode {
    if (!this.config.enabled) return ConnectionMode.DISABLED;
    const [host, cloudCred] =
      this.provider === "milvus"
        ? [this.milvusEffectiveHost(), this.config.milvus_token]
        : [this.config.qdrant_host, this.config.qdrant_api_key];
    if (cloudCred) return ConnectionMode.CLOUD;
    if (VectorStoreConnector.LOCAL_HOSTS.has(host)) return ConnectionMode.LOCAL_DOCKER;
    return ConnectionMode.CUSTOM;
  }

  /**
   * Fail closed on a missing/weak credential for a remote store (F8/D4). A local store
   * (LOCAL_DOCKER) is exempt. Override with CONTINUUM_ALLOW_INSECURE=1.
   */
  private enforceCredential(): void {
    const mode = this.mode;
    if (mode !== ConnectionMode.CUSTOM && mode !== ConnectionMode.CLOUD) return;
    if (this.provider === "milvus") {
      enforceCredential({
        service: "Milvus vector store",
        credential: this.config.milvus_token,
        envVar: "MILVUS_TOKEN",
      });
    } else {
      enforceCredential({
        service: "Qdrant vector store",
        credential: this.config.qdrant_api_key,
        envVar: "QDRANT_API_KEY",
      });
    }
  }

  /**
   * The mem0 `vector_store` config block (byte-identical to Python's). The Milvus token is always a
   * string: mem0 re-validates the dumped config and rejects a null token.
   * @throws InsecureConfigurationError for a remote store without a strong credential.
   */
  toMem0Block(): Mem0VectorStoreBlock {
    this.enforceCredential();
    const c = this.config;
    if (this.provider === "milvus") {
      return {
        provider: "milvus",
        config: {
          collection_name: c.milvus_collection,
          embedding_model_dims: c.embedding_dims,
          url: this.milvusUri(),
          token: c.milvus_token || "",
        },
      };
    }
    return {
      provider: "qdrant",
      config: {
        host: c.qdrant_host,
        port: c.qdrant_port,
        collection_name: c.qdrant_collection,
        embedding_model_dims: c.embedding_dims,
        ...(c.qdrant_api_key ? { api_key: c.qdrant_api_key } : {}),
      },
    };
  }

  /** {@link toMem0Block} with camelCase keys, for the `mem0ai` npm package. */
  toMem0JsBlock(): Mem0JsVectorStoreBlock {
    const block = this.toMem0Block();
    if (block.provider === "milvus") {
      const { collection_name, embedding_model_dims, url, token } = block.config;
      return {
        provider: "milvus",
        config: {
          collectionName: collection_name,
          embeddingModelDims: embedding_model_dims,
          url,
          token,
        },
      };
    }
    const { host, port, collection_name, embedding_model_dims, api_key } = block.config;
    return {
      provider: "qdrant",
      config: {
        host,
        port,
        collectionName: collection_name,
        embeddingModelDims: embedding_model_dims,
        ...(api_key ? { apiKey: api_key } : {}),
      },
    };
  }

  /** A standalone client for health probing (not the client mem0 uses). */
  async connect(): Promise<VectorStoreProbeClient> {
    if (this.provider === "milvus") {
      const { MilvusClient } = await import(/* webpackIgnore: true */ MILVUS_SDK);
      return new MilvusClient({ address: this.milvusUri(), token: this.config.milvus_token || "" });
    }
    const { QdrantClient } = await import("@qdrant/js-client-rest");
    return new QdrantClient({
      host: this.config.qdrant_host,
      port: this.config.qdrant_port,
      apiKey: this.config.qdrant_api_key ?? undefined,
      timeout: 5000,
    }) as VectorStoreProbeClient;
  }

  /** Probe the vector store: false on any failure, never throws. The probe client is closed. */
  override async aping(): Promise<boolean> {
    let client: VectorStoreProbeClient | null = null;
    try {
      client = await this.connect();
      const probe = this.provider === "milvus" ? client.listCollections : client.getCollections;
      if (typeof probe !== "function") throw new TypeError("probe client cannot list collections");
      await probe.call(client);
      return true;
    } catch (e) {
      logger.debug("Vector store connector aping failed: %s", pyStr(e));
      return false;
    } finally {
      try {
        await client?.closeConnection?.();
      } catch {
        // closing a probe client must not fail the probe
      }
    }
  }

  override describe(): ConnectorDescription {
    const d: ConnectorDescription = { ...super.describe(), provider: this.provider };
    const c = this.config;
    if (this.provider === "milvus") {
      return {
        ...d,
        uri: this.milvusUri(),
        host: this.milvusEffectiveHost(),
        port: c.milvus_port,
        collection: c.milvus_collection,
        token: c.milvus_token ? maskValue(c.milvus_token) : null,
      };
    }
    return {
      ...d,
      host: c.qdrant_host,
      port: c.qdrant_port,
      collection: c.qdrant_collection,
      api_key: c.qdrant_api_key ? maskValue(c.qdrant_api_key) : null,
    };
  }
}
