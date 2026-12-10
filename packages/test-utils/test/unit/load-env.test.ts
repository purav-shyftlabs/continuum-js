import { writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { expect } from "vitest";
import { test } from "../../src/fixtures.js";
import { loadEnv } from "../../src/setup/load-env.js";

const key = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/).map((k) => `CTU_LOADENV_${k}`);
const value = fc.stringMatching(/^[A-Za-z0-9_.:/-]{0,30}$/);

test("loadEnv sets every key of a generated .env file", ({ tmpDir }) => {
  fc.assert(
    fc.property(fc.dictionary(key, value, { minKeys: 1 }), (vars) => {
      const file = join(tmpDir, `${Math.random()}.env`);
      writeFileSync(
        file,
        Object.entries(vars)
          .map(([k, v]) => `${k}=${v}\n`)
          .join(""),
      );
      for (const k of Object.keys(vars)) delete process.env[k];
      loadEnv(file);
      for (const [k, v] of Object.entries(vars)) expect(process.env[k]).toBe(v);
      for (const k of Object.keys(vars)) delete process.env[k];
    }),
    { numRuns: 30 },
  );
});

test("loadEnv ignores a missing file", ({ tmpDir }) => {
  fc.assert(
    fc.property(fc.uuid(), (name) => {
      expect(() => loadEnv(join(tmpDir, name))).not.toThrow();
    }),
  );
});
