// TS-only: importing the Redis connector does not load ioredis; the first client build loads it
// synchronously, and the client is the same ioredis class `import("ioredis")` gives.
import { createRequire } from "node:module";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const ioredisLoaded = (): boolean =>
  Object.keys(require.cache).some((k) => /[\\/]ioredis[\\/]built[\\/]/.test(k));

describe("ioredis loads on first use", () => {
  it("is not loaded on import, is loaded by the first buildClient, and is ready synchronously", async () => {
    expect(ioredisLoaded()).toBe(false);
    const mod = await import("../../src/redis.js");
    const { SessionConfig } = await import("@shyftlabs/continuum-session");
    expect(ioredisLoaded()).toBe(false);
    expect(mod.ioredisReady()).toBe(true);
    const { Redis } = await import("ioredis");
    fc.assert(
      fc.property(
        fc.integer({ min: 1024, max: 65535 }),
        fc.stringMatching(/^[a-z]{3,10}$/),
        (port, host) => {
          const connector = new mod.RedisConnector(
            new SessionConfig({
              redis_host: host,
              redis_port: port,
              redis_password: "a-Strong-p4ssword!",
            }),
          );
          const client = connector.buildClient();
          expect(client).toBeInstanceOf(Redis);
          expect(client.options.host).toBe(host);
          expect(client.options.port).toBe(port);
          client.disconnect();
        },
      ),
      { numRuns: 10 },
    );
    expect(ioredisLoaded()).toBe(true);
    expect(await mod.ensureIoredisLoaded()).toBe(true);
  });
});
