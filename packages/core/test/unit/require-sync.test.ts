// TS-only: requireSync loads an installed CommonJS module synchronously (the same exports `require`
// returns), gives null for a module that is not installed, and undefined without a parent URL.
import { createRequire } from "node:module";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canRequireSync, requireSync } from "../../src/utils/require-sync.js";

describe("requireSync", () => {
  it("returns the module require() returns", () => {
    expect(canRequireSync(import.meta.url)).toBe(true);
    const viaRequire = createRequire(import.meta.url)("zod");
    expect(requireSync("zod", import.meta.url)).toBe(viaRequire);
  });

  it("returns null for modules that are not installed, undefined without a parent", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{3,20}$/), (name) => {
        expect(requireSync(`continuum-missing-${name}`, import.meta.url)).toBeNull();
        expect(requireSync(name, undefined)).toBeUndefined();
      }),
    );
    expect(canRequireSync(undefined)).toBe(false);
  });
});
