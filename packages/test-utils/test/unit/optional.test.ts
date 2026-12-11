import fc from "fast-check";
import { expect, it } from "vitest";
import { canImport } from "../../src/optional.js";

// Each failing import() is a module-runner round trip to the vitest main process (resolve walks
// node_modules): ~5 ms alone, but 0.1-1.1 s each when the full suite saturates the main process. So a
// few runs (the outcome does not depend on the name) and a timeout sized for that worst case.
it("canImport is true for installed modules and false for missing ones", {
  timeout: 30_000,
}, async () => {
  expect(await canImport("node:path")).toBe(true);
  expect(await canImport("fast-check")).toBe(true);
  await fc.assert(
    fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{4,20}$/), async (name) => {
      expect(await canImport(`@shyftlabs-missing/continuum-${name}`)).toBe(false);
    }),
    { numRuns: 5 },
  );
});
