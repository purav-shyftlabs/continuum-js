// Real-service fixtures for integration tests (Python root conftest). Each one skips the test when
// its service (or optional client package) is unavailable, and closes the client afterwards.
import { Redis } from "ioredis";

type Use<T> = (value: T) => Promise<void>;
/** The part of the vitest test context a service fixture needs. */
export type SkipCtx = { skip(note?: string): never };
// Variable specifiers keep optional clients out of the type graph until their packages are added.
const importOptional = (spec: string): Promise<Record<string, unknown>> => import(spec);

const env = (k: string, d: string) => process.env[k] || d;

export async function realRedis(ctx: SkipCtx, use: Use<Redis>): Promise<void> {
  const pw = env("SESSION_REDIS_PASSWORD", "sdk123456789");
  const r = new Redis({
    host: env("SESSION_REDIS_HOST", "localhost"),
    port: Number(env("SESSION_REDIS_PORT", "6380")),
    password: pw || undefined,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
  });
  r.on("error", () => {}); // failures surface through connect()/ping(); keep ioredis from logging them
  try {
    await r.connect();
    await r.ping();
  } catch {
    r.disconnect();
    ctx.skip("Redis not available on port 6380");
  }
  try {
    await use(r);
  } finally {
    await r.quit();
  }
}

// shortcut: qdrant/milvus clients are typed loosely until 05 adds their packages; type them then.
export interface QdrantLike {
  getCollections(): Promise<unknown>;
}
export async function realQdrant(ctx: SkipCtx, use: Use<QdrantLike>): Promise<void> {
  const host = env("QDRANT_HOST", "localhost");
  const port = Number(env("QDRANT_PORT", "6333"));
  let client: QdrantLike;
  try {
    const { QdrantClient } = (await importOptional("@qdrant/js-client-rest")) as {
      QdrantClient: new (o: { host: string; port: number }) => QdrantLike;
    };
    client = new QdrantClient({ host, port });
    await client.getCollections();
  } catch {
    return ctx.skip("Qdrant not available on port 6333");
  }
  await use(client);
}

export interface MilvusLike {
  listCollections(): Promise<unknown>;
  closeConnection(): unknown;
}
export async function realMilvus(ctx: SkipCtx, use: Use<MilvusLike>): Promise<void> {
  const uri = env("MILVUS_URI", "http://localhost:19530");
  let mod: Record<string, unknown>;
  try {
    mod = await importOptional("@zilliz/milvus2-sdk-node");
  } catch {
    return ctx.skip("@zilliz/milvus2-sdk-node not installed");
  }
  const { MilvusClient } = mod as {
    MilvusClient: new (o: { address: string; token?: string }) => MilvusLike;
  };
  let client: MilvusLike | undefined;
  try {
    client = new MilvusClient({ address: uri, token: process.env.MILVUS_TOKEN || undefined });
    await client.listCollections();
  } catch {
    await client?.closeConnection();
    return ctx.skip(`Milvus not available at ${uri}`);
  }
  try {
    await use(client);
  } finally {
    await client.closeConnection();
  }
}
