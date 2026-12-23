// TS-only: the digest helpers return exactly the SHA-256 / HMAC-SHA256 hex that node:crypto and
// @noble/hashes return, for generated text and keys. On Node they use the built-in crypto, so
// @noble/hashes (the edge fallback) is never loaded here.
import { createHash, createHmac } from "node:crypto";
import { createRequire } from "node:module";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const nobleLoaded = (): boolean =>
  Object.keys(require.cache).some((k) => /[\\/]@noble[\\/]hashes[\\/]/.test(k));

/** Next.js's edge sandbox: `EdgeRuntime` is set and `process.getBuiltinModule` throws when called. */
async function inNextEdgeSandbox<T>(load: () => Promise<T>): Promise<T> {
  const g = globalThis as { EdgeRuntime?: string };
  const original = process.getBuiltinModule;
  g.EdgeRuntime = "edge-runtime";
  process.getBuiltinModule = (() => {
    throw new Error("A Node.js API is used (process.getBuiltinModule)");
  }) as typeof process.getBuiltinModule;
  vi.resetModules();
  try {
    return await load();
  } finally {
    process.getBuiltinModule = original;
    delete g.EdgeRuntime;
    vi.resetModules();
  }
}

describe("sha256Hex / hmacSha256Hex", () => {
  // First: the edge test below loads @noble/hashes into the module cache (Bun counts it there).
  it("use the built-in crypto on Node, not @noble/hashes", async () => {
    const core = await import("../../src/index.js");
    expect(core.sha256Hex("")).toBe(createHash("sha256").update("").digest("hex"));
    expect(nobleLoaded()).toBe(false);
  });

  it("fall back to @noble/hashes in Next.js's edge sandbox", async () => {
    const digest = await inNextEdgeSandbox(async () => {
      const mod = await import("../../src/utils/digest.js");
      await vi.waitFor(() => mod.sha256Hex("")); // @noble/hashes loads asynchronously
      return mod;
    });
    fc.assert(
      fc.property(fc.string(), (s) => {
        expect(digest.sha256Hex(s)).toBe(createHash("sha256").update(s, "utf8").digest("hex"));
      }),
    );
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
