// TS-only: on Next.js's edge runtime (NEXT_RUNTIME=edge, replaced at build time) run-state
// persistence never imports ioredis: it reports itself disabled, as when ioredis is missing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunStateManager } from "../../../src/persistence/state.js";

describe("RunStateManager on the edge runtime (TS-only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is disabled without importing ioredis", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const manager = new RunStateManager({ redisHost: "127.0.0.1", redisPort: 1 });
    expect(await manager.ready).toBe(false);
    expect(manager.isEnabled).toBe(false);
  });
});
