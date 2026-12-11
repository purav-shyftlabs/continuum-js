// TS-only: the digest helpers return exactly the SHA-256 / HMAC-SHA256 hex that node:crypto and the
// previous direct @noble/hashes calls return, for generated text and keys, and @noble/hashes (with the
// node:crypto it pulls in) is loaded on the first digest, not when core loads.
import { createHash, createHmac } from "node:crypto";
import { createRequire } from "node:module";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const nobleLoaded = (): boolean =>
  Object.keys(require.cache).some((k) => /[\\/]@noble[\\/]hashes[\\/]/.test(k));

describe("sha256Hex / hmacSha256Hex", () => {
  it("load @noble/hashes on the first digest only", async () => {
    expect(nobleLoaded()).toBe(false);
    const core = await import("../../src/index.js");
    expect(nobleLoaded()).toBe(false);
    expect(core.sha256Hex("")).toBe(createHash("sha256").update("").digest("hex"));
    expect(nobleLoaded()).toBe(true);
  });

  it("match node:crypto and @noble/hashes on generated input", async () => {
    const { hmacSha256Hex, sha256Hex } = await import("../../src/utils/digest.js");
    const { sha256 } = await import("@noble/hashes/sha256");
    const { hmac } = await import("@noble/hashes/hmac");
    const { bytesToHex, utf8ToBytes } = await import("@noble/hashes/utils");
    const text = fc.oneof(
      fc.string(),
      fc.string({ unit: "grapheme" }),
      fc.string({ unit: "binary" }),
    );
    fc.assert(
      fc.property(text, text, (key, s) => {
        const enc = (x: string) => Buffer.from(new TextEncoder().encode(x));
        expect(sha256Hex(s)).toBe(createHash("sha256").update(enc(s)).digest("hex"));
        expect(sha256Hex(s)).toBe(bytesToHex(sha256(utf8ToBytes(s))));
        expect(hmacSha256Hex(key, s)).toBe(
          createHmac("sha256", enc(key)).update(enc(s)).digest("hex"),
        );
        expect(hmacSha256Hex(key, s)).toBe(
          bytesToHex(hmac(sha256, utf8ToBytes(key), utf8ToBytes(s))),
        );
      }),
      { numRuns: 300 },
    );
  });
});
