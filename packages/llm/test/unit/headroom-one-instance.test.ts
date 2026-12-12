// TS-only: CommonJS and ESM consumers see one Headroom module instance. LLMClient loads
// @shyftlabs/continuum-headroom on demand; its CommonJS build used `import()`, which loads the ESM
// build, so in a CJS process the runner's per-run compressor (bound in the require copy) never saw a
// call: per-run totals stayed 0 and the retrieve authorization set stayed empty. The built packages
// are loaded in child processes, once with require and once with import, against a sidecar stub.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";

const pkgDir = fileURLToPath(new URL("../../", import.meta.url));
const child = (file: string) => fileURLToPath(new URL(`./headroom-child/${file}`, import.meta.url));
// Bun applies each package's tsconfig "paths" (src/) at run time; the children must load dist/.
const runtimeArgs = process.versions.bun ? [`--tsconfig-override=${child("tsconfig.json")}`] : [];

describe("one Headroom instance for CommonJS and ESM", () => {
  beforeAll(() => {
    // The children load dist/ (CI builds first); build only when it is missing.
    for (const p of ["llm", "headroom", "core"]) {
      const dir = `${pkgDir}../${p}/`;
      if (!existsSync(`${dir}dist/index.cjs`) || !existsSync(`${dir}dist/index.js`)) {
        execFileSync("pnpm", ["run", "build"], { cwd: dir, stdio: "ignore" });
      }
    }
  }, 240_000);

  it.each(["check.cjs", "check.mjs"])(
    "%s: LLMClient compresses through the run's compressor (totals and retrieve authorization)",
    (file) => {
      fc.assert(
        fc.property(fc.stringMatching(/^[0-9a-f]{24}$/), (hash) => {
          const out = JSON.parse(
            execFileSync(process.execPath, [...runtimeArgs, child(file), hash], {
              cwd: pkgDir,
              encoding: "utf8",
            })
              .trim()
              .split("\n")
              .at(-1) as string,
          ) as {
            answered: boolean;
            calls: number;
            issued: string[];
            retrieved: string;
            forged: string;
          };
          expect(out.answered).toBe(true);
          expect(out.calls).toBe(1);
          expect(out.issued).toEqual([hash]);
          expect(out.retrieved).toBe(`original-${hash}`);
          expect(out.forged).not.toContain("original-");
        }),
        { numRuns: 3 },
      );
    },
    120_000,
  );
});
