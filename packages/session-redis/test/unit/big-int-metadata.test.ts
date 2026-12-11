// TS-only: a Python-written integer beyond 2**53 in SessionMetadata.custom survives every TS
// read-modify-write of the metadata exactly (Python's json.loads/json.dumps keeps it).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { newMock, redisProvider } from "./helpers.js";

const big = fc.oneof(
  fc.bigInt({ min: 2n ** 53n, max: 10n ** 40n }),
  fc.bigInt({ min: -(10n ** 40n), max: -(2n ** 53n) }),
);

describe("RedisSessionProvider big-int metadata", () => {
  it("keeps the digits of a custom integer through getOrCreateSession and addMessage", async () => {
    await fc.assert(
      fc.asyncProperty(big, async (n) => {
        const redis = newMock();
        const p = redisProvider(redis);
        const sid = await p.getOrCreateSession("big-int");
        const key = p._getMetadataKey(sid);
        const raw = (await redis.get(key)) as string;
        expect(raw).toContain('"custom": {}');
        await redis.set(key, raw.replace('"custom": {}', `"custom": {"id": ${n}}`));
        await p.getOrCreateSession("big-int");
        await p.addMessage(sid, { role: "user", content: "hi" });
        expect(await redis.get(key)).toContain(`"custom": {"id": ${n}}`);
        const meta = await p.getSessionMetadata(sid);
        expect(JSON.stringify(meta?.custom)).toBe(`{"id":${n}}`);
      }),
      { numRuns: 25 },
    );
  });
});
