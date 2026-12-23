// TS-only: on Next.js's edge runtime (NEXT_RUNTIME=edge) the Redis trace store never imports
// ioredis; each call reports the store unavailable instead of failing the build.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedisTraceStore } from "../../src/store.js";

describe("RedisTraceStore on the edge runtime (TS-only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("rejects its client with a clear message", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const store = new RedisTraceStore({ host: "127.0.0.1", port: 1 });
    await expect(store.client()).rejects.toThrow(/cannot run on the edge runtime/);
  });
});
