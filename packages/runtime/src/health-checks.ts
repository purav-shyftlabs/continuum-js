// The dependency probes of continuum/core/health.py (spec 06 §3.9 messages, §4.11 clients). The
// optional client packages load through `healthInternals.importModule`, which tests replace.
import { pyStr, resolveMilvusUri, settings } from "@shyftlabs/continuum-core";
import { getContextWindowManager } from "@shyftlabs/continuum-llm";
import { langfuseAuthCheck } from "@shyftlabs/continuum-observability";
import * as containerModule from "./container.js";
import { HealthCheckResult, HealthStatus } from "./health-types.js";

/** Seams the tests replace (Python tests patch module attributes). */
export const healthInternals: {
  importModule: (name: string) => Promise<Record<string, unknown>>;
  langfuseAuthCheck: typeof langfuseAuthCheck;
} = {
  importModule: (name) => import(/* @vite-ignore */ name),
  langfuseAuthCheck: (...args) => langfuseAuthCheck(...args),
};

type Ctor = new (...args: never[]) => Record<string, (...a: unknown[]) => Promise<unknown>>;

/** The named export (or default) of an optional package, or null when it is not installed. */
async function load(pkg: string, name: string): Promise<Ctor | null> {
  try {
    const mod = await healthInternals.importModule(pkg);
    const def = mod.default as Record<string, unknown> | undefined;
    return (mod[name] ?? def?.[name] ?? def) as Ctor;
  } catch {
    return null;
  }
}

const since = (start: number): number => performance.now() - start;
const str = (e: unknown): string => pyStr(e);

/** Session persistence: DEGRADED when the SessionClient fell back to the in-memory store. */
export async function checkSessionPersistence(): Promise<HealthCheckResult> {
  const start = performance.now();
  const name = "session_persistence";
  if (!settings.sessionEnabled) {
    return new HealthCheckResult({
      name,
      status: HealthStatus.HEALTHY,
      message: "Sessions disabled (SESSION_ENABLED=false)",
      details: { enabled: false, persistence_degraded: false },
    });
  }
  try {
    const container = containerModule.getContainer();
    // Observe, never initialize: creating the session client cascades into the memory client.
    if (!container.hasSessionClient()) {
      return new HealthCheckResult({
        name,
        status: HealthStatus.HEALTHY,
        message: "Session client not initialized yet",
        latencyMs: since(start),
        details: { enabled: true, persistence_degraded: false, initialized: false },
      });
    }
    const degraded = Boolean(container.sessionClient?.persistenceDegraded);
    return new HealthCheckResult({
      name,
      status: degraded ? HealthStatus.DEGRADED : HealthStatus.HEALTHY,
      message: degraded
        ? "Session persistence degraded to non-durable in-memory store"
        : "Session persistence active (durable backend)",
      latencyMs: since(start),
      details: { enabled: true, persistence_degraded: degraded },
    });
  } catch (e) {
    return new HealthCheckResult({
      name,
      status: HealthStatus.UNKNOWN,
      message: `Could not determine session persistence state: ${str(e)}`,
    });
  }
}

/** Redis connectivity (PING + INFO server). */
export async function checkRedis(signal?: AbortSignal): Promise<HealthCheckResult> {
  const start = performance.now();
  const s = settings;
  if (!s.sessionEnabled) {
    return new HealthCheckResult({
      name: "redis",
      status: HealthStatus.HEALTHY,
      message: "Redis disabled (SESSION_ENABLED=false)",
      details: { enabled: false },
    });
  }
  const Redis = await load("ioredis", "Redis");
  if (!Redis) {
    return new HealthCheckResult({
      name: "redis",
      status: HealthStatus.UNHEALTHY,
      message: "redis package not installed",
    });
  }
  let client: InstanceType<Ctor> | undefined;
  const abort = () => client?.disconnect?.();
  try {
    client = new Redis({
      host: s.sessionRedisHost,
      port: s.sessionRedisPort,
      password: s.sessionRedisPassword || undefined,
      db: s.sessionRedisDb,
      tls: s.sessionRedisSsl ? {} : undefined,
      connectTimeout: 5000,
      commandTimeout: 5000,
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    } as never);
    signal?.addEventListener("abort", abort, { once: true });
    await client.ping?.();
    const info = String(await client.info?.("server"));
    await client.quit?.();
    const version = /^redis_version:(.*)$/m.exec(info)?.[1]?.trim() ?? "unknown";
    return new HealthCheckResult({
      name: "redis",
      status: HealthStatus.HEALTHY,
      message: "Redis connection successful",
      latencyMs: since(start),
      details: {
        enabled: true,
        host: s.sessionRedisHost,
        port: s.sessionRedisPort,
        redis_version: version,
      },
    });
  } catch (e) {
    client?.disconnect?.();
    return new HealthCheckResult({
      name: "redis",
      status: HealthStatus.UNHEALTHY,
      message: `Redis connection failed: ${str(e)}`,
      latencyMs: since(start),
      details: { host: s.sessionRedisHost, port: s.sessionRedisPort, error: str(e) },
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** Qdrant connectivity (collection count). */
export async function checkQdrant(): Promise<HealthCheckResult> {
  const start = performance.now();
  const s = settings;
  if (!s.memoryEnabled) {
    return new HealthCheckResult({
      name: "qdrant",
      status: HealthStatus.HEALTHY,
      message: "Qdrant disabled (MEMORY_ENABLED=false)",
      details: { enabled: false },
    });
  }
  const QdrantClient = await load("@qdrant/js-client-rest", "QdrantClient");
  if (!QdrantClient) {
    return new HealthCheckResult({
      name: "qdrant",
      status: HealthStatus.UNHEALTHY,
      message: "qdrant-client package not installed",
    });
  }
  try {
    const client = new QdrantClient({
      host: s.qdrantHost,
      port: s.qdrantPort,
      apiKey: s.qdrantApiKey || undefined,
      timeout: 5000,
      checkCompatibility: false,
    } as never);
    const res = (await client.getCollections?.()) as { collections: unknown[] };
    return new HealthCheckResult({
      name: "qdrant",
      status: HealthStatus.HEALTHY,
      message: "Qdrant connection successful",
      latencyMs: since(start),
      details: {
        enabled: true,
        host: s.qdrantHost,
        port: s.qdrantPort,
        collection_count: res.collections.length,
      },
    });
  } catch (e) {
    return new HealthCheckResult({
      name: "qdrant",
      status: HealthStatus.UNHEALTHY,
      message: `Qdrant connection failed: ${str(e)}`,
      latencyMs: since(start),
      details: { host: s.qdrantHost, port: s.qdrantPort, error: str(e) },
    });
  }
}

const milvusUri = (): string =>
  resolveMilvusUri(settings.milvusUri, settings.milvusHost, settings.milvusPort);

/** Milvus connectivity (collection count). */
export async function checkMilvus(): Promise<HealthCheckResult> {
  const start = performance.now();
  if (!settings.memoryEnabled) {
    return new HealthCheckResult({
      name: "milvus",
      status: HealthStatus.HEALTHY,
      message: "Milvus disabled (MEMORY_ENABLED=false)",
      details: { enabled: false },
    });
  }
  const MilvusClient = await load("@zilliz/milvus2-sdk-node", "MilvusClient");
  if (!MilvusClient) {
    return new HealthCheckResult({
      name: "milvus",
      status: HealthStatus.UNHEALTHY,
      message:
        "@zilliz/milvus2-sdk-node package not installed. Run: npm install @zilliz/milvus2-sdk-node",
    });
  }
  try {
    const uri = milvusUri();
    const client = new MilvusClient({ address: uri, token: settings.milvusToken || "" } as never);
    const res = (await client.showCollections?.()) as { data: unknown[] };
    await client.closeConnection?.();
    return new HealthCheckResult({
      name: "milvus",
      status: HealthStatus.HEALTHY,
      message: "Milvus connection successful",
      latencyMs: since(start),
      details: { enabled: true, uri, collection_count: res.data.length },
    });
  } catch (e) {
    return new HealthCheckResult({
      name: "milvus",
      status: HealthStatus.UNHEALTHY,
      message: `Milvus connection failed: ${str(e)}`,
      latencyMs: since(start),
      details: { uri: milvusUri(), error: str(e) },
    });
  }
}

/** Langfuse authentication (`GET /api/public/projects`, spec 06 §4.2). */
export async function checkLangfuse(signal?: AbortSignal): Promise<HealthCheckResult> {
  const start = performance.now();
  const s = settings;
  if (!s.langfuseEnabled) {
    return new HealthCheckResult({
      name: "langfuse",
      status: HealthStatus.HEALTHY,
      message: "Langfuse disabled (LANGFUSE_ENABLED=false)",
      details: { enabled: false },
    });
  }
  if (!s.langfusePublicKey || !s.langfuseSecretKey) {
    return new HealthCheckResult({
      name: "langfuse",
      status: HealthStatus.DEGRADED,
      message: "Langfuse credentials not configured",
      details: { enabled: true, configured: false },
    });
  }
  // No "langfuse package not installed" branch: the check uses the built-in fetch.
  try {
    const ok = await healthInternals.langfuseAuthCheck(
      s.langfuseHost,
      s.langfusePublicKey,
      s.langfuseSecretKey,
      signal,
    );
    return ok
      ? new HealthCheckResult({
          name: "langfuse",
          status: HealthStatus.HEALTHY,
          message: "Langfuse authentication successful",
          latencyMs: since(start),
          details: { enabled: true, configured: true, host: s.langfuseHost },
        })
      : new HealthCheckResult({
          name: "langfuse",
          status: HealthStatus.UNHEALTHY,
          message: "Langfuse authentication failed",
          latencyMs: since(start),
          details: { enabled: true, host: s.langfuseHost },
        });
  } catch (e) {
    return new HealthCheckResult({
      name: "langfuse",
      status: HealthStatus.UNHEALTHY,
      message: `Langfuse connection failed: ${str(e)}`,
      latencyMs: since(start),
      details: { host: s.langfuseHost, error: str(e) },
    });
  }
}

/** LLM configuration: any provider key set, and the default model's limits. */
export async function checkLlm(): Promise<HealthCheckResult> {
  const start = performance.now();
  const s = settings;
  const keys = {
    openai: Boolean(s.openaiApiKey),
    anthropic: Boolean(s.anthropicApiKey),
    gemini: Boolean(s.geminiApiKey),
    azure: Boolean(s.azureApiKey),
  };
  if (!Object.values(keys).some(Boolean)) {
    return new HealthCheckResult({
      name: "llm",
      status: HealthStatus.DEGRADED,
      message: "No LLM API keys configured",
      details: { openai: false, anthropic: false, gemini: false, azure: false },
    });
  }
  const model = s.defaultLlmModel;
  try {
    const limits = getContextWindowManager().getModelLimits(model);
    return new HealthCheckResult({
      name: "llm",
      status: HealthStatus.HEALTHY,
      message: `LLM configured with model: ${model}`,
      latencyMs: since(start),
      details: { default_model: model, ...keys, max_tokens: limits.maxTokens },
    });
  } catch (e) {
    return new HealthCheckResult({
      name: "llm",
      status: HealthStatus.DEGRADED,
      message: `LLM check warning: ${str(e)}`,
      latencyMs: since(start),
      details: { default_model: s.defaultLlmModel, ...keys, warning: str(e) },
    });
  }
}

/** Temporal connectivity (connect, then close the throwaway connection). */
export async function checkTemporal(): Promise<HealthCheckResult> {
  const start = performance.now();
  const s = settings;
  if (!s.temporalEnabled) {
    return new HealthCheckResult({
      name: "temporal",
      status: HealthStatus.HEALTHY,
      message: "Temporal disabled (TEMPORAL_ENABLED=false)",
      details: { enabled: false },
    });
  }
  const Connection = (await load("@temporalio/client", "Connection")) as unknown as {
    connect(options: { address: string }): Promise<{ close(): Promise<void> }>;
  } | null;
  if (!Connection) {
    return new HealthCheckResult({
      name: "temporal",
      status: HealthStatus.DEGRADED,
      message: "temporalio package not installed (npm install @temporalio/client)",
      details: { enabled: true, installed: false },
    });
  }
  try {
    // Connection.connect takes no AbortSignal; the connection is closed as soon as it opens.
    const connection = await Connection.connect({ address: s.temporalHost });
    const latencyMs = since(start);
    await connection.close();
    return new HealthCheckResult({
      name: "temporal",
      status: HealthStatus.HEALTHY,
      message: "Temporal connection successful",
      latencyMs,
      details: { enabled: true, host: s.temporalHost, namespace: s.temporalNamespace },
    });
  } catch (e) {
    return new HealthCheckResult({
      name: "temporal",
      status: HealthStatus.UNHEALTHY,
      message: `Temporal connection failed: ${str(e)}`,
      latencyMs: since(start),
      details: { host: s.temporalHost, namespace: s.temporalNamespace, error: str(e) },
    });
  }
}
