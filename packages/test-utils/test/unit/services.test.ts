import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { realMilvus, realQdrant, realRedis } from "../../src/services.js";

class Skipped extends Error {}
const ctx = {
  skip: (note?: string): never => {
    throw new Skipped(note);
  },
};

/** A port nothing listens on: bind an ephemeral port, then release it. */
async function deadPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as { port: number };
  await new Promise((r) => srv.close(r));
  return port;
}

describe("services", () => {
  it.each([1, 2, 3])("realRedis skips when Redis is unreachable (#%i)", async () => {
    vi.stubEnv("SESSION_REDIS_HOST", "127.0.0.1");
    vi.stubEnv("SESSION_REDIS_PORT", String(await deadPort()));
    const use = vi.fn(async () => {});
    await expect(realRedis(ctx, use)).rejects.toThrow("Redis not available on port 6380");
    expect(use).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])(
    "realQdrant and realMilvus skip without a client or server (#%i)",
    async () => {
      const port = String(await deadPort());
      vi.stubEnv("QDRANT_HOST", "127.0.0.1");
      vi.stubEnv("QDRANT_PORT", port);
      vi.stubEnv("MILVUS_URI", `http://127.0.0.1:${port}`);
      const use = vi.fn(async () => {});
      await expect(realQdrant(ctx, use)).rejects.toThrow(Skipped);
      await expect(realMilvus(ctx, use)).rejects.toThrow(Skipped);
      expect(use).not.toHaveBeenCalled();
    },
  );
});
