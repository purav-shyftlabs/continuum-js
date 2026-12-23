// TS-only: on Next.js's edge runtime (NEXT_RUNTIME=edge) the connector never imports ioredis:
// with no synchronous loader (as on edge), ensureIoredisLoaded resolves false.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@shyftlabs/continuum-core", async (orig) => ({
  ...(await orig<object>()),
  requireSync: () => undefined,
}));

describe("ensureIoredisLoaded on the edge runtime (TS-only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reports ioredis unavailable without importing it", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const { ensureIoredisLoaded } = await import("../../src/redis.js");
    expect(await ensureIoredisLoaded()).toBe(false);
  });
});
