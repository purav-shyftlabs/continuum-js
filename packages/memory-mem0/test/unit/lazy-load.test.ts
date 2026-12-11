// TS-only: importing the package registers "mem0" without loading mem0ai (about 250 ms with its
// native better-sqlite3); mem0ai loads once, on the first Mem0Provider (or loadMem0Memory call).
import { createRequire } from "node:module";
import { listProviders } from "@shyftlabs/continuum-memory";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const mem0Loaded = (): boolean =>
  Object.keys(require.cache).some((k) => /[\\/]mem0ai[\\/]/.test(k));

describe("mem0ai loads lazily", () => {
  it("registers mem0 on import, loads mem0ai only when first asked, and only once", async () => {
    expect(mem0Loaded()).toBe(false);
    const pkg = await import("../../src/index.js");
    expect(pkg.MEM0_AVAILABLE).toBe(true);
    expect(listProviders()).toContain("mem0");
    expect(mem0Loaded()).toBe(false);
    const first = pkg.loadMem0Memory();
    expect(first).not.toBeNull();
    expect(mem0Loaded()).toBe(true);
    expect(pkg.loadMem0Memory()).toBe(first);
  });
});
