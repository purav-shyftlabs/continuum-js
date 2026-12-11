// TS-only: TemporalClient.connect() must find @shyftlabs/continuum-connectors from the application when a
// linked or workspace install cannot resolve it from this package's real path (no Python analogue:
// Python imports resolve from sys.path, not from the importing file).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadConnectors } from "../../src/client.js";

const notFound = (): Error =>
  Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });

/** An app directory whose node_modules holds a fake @shyftlabs/continuum-connectors with tsup's dual entries. */
function makeApp(dirName: string): string {
  const root = mkdtempSync(join(tmpdir(), "chk-temporal-conn-"));
  const app = join(root, dirName);
  const pkg = join(app, "node_modules", "@shyftlabs", "continuum-connectors");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  const entry = (file: string) => ({ types: "./dist/temporal.d.ts", default: `./dist/${file}` });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "@shyftlabs/continuum-connectors",
      type: "module",
      exports: { "./temporal": { import: entry("temporal.js"), require: entry("temporal.cjs") } },
    }),
  );
  writeFileSync(join(pkg, "dist", "temporal.js"), 'export const kind = "esm";\n');
  writeFileSync(join(pkg, "dist", "temporal.cjs"), 'exports.kind = "cjs";\n');
  return app;
}

const dirNames = fc.stringMatching(/^[a-z][a-z0-9 _-]{0,11}$/);

describe("loadConnectors", () => {
  it("uses the bare import when it resolves", async () => {
    const mod = { TemporalConnector: class {} };
    const seen: string[] = [];
    const out = await loadConnectors(async (url) => {
      seen.push(url);
      return mod;
    }, "/nonexistent");
    expect(out).toBe(mod);
    expect(seen).toEqual(["@shyftlabs/continuum-connectors/temporal"]);
  });

  it("falls back to the app's ESM entry when the bare import is not found", async () => {
    await fc.assert(
      fc.asyncProperty(dirNames, async (name) => {
        const app = makeApp(name);
        try {
          const seen: string[] = [];
          const out = (await loadConnectors(async (url) => {
            seen.push(url);
            if (!url.startsWith("file:")) throw notFound();
            return import(url);
          }, app)) as { kind: string };
          expect(out.kind).toBe("esm");
          expect(fileURLToPath(seen[1] ?? "").startsWith(realpathSync(app))).toBe(true);
        } finally {
          rmSync(join(app, ".."), { recursive: true, force: true });
        }
      }),
      { numRuns: 10 },
    );
  });

  it("rethrows the original error when the app cannot resolve it either", async () => {
    const err = notFound();
    const empty = mkdtempSync(join(tmpdir(), "chk-temporal-conn-"));
    try {
      await expect(loadConnectors(async () => Promise.reject(err), empty)).rejects.toBe(err);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("does not mask other load errors", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), async (code) => {
        fc.pre(code !== "ERR_MODULE_NOT_FOUND");
        const err = Object.assign(new Error("boom"), { code });
        await expect(loadConnectors(async () => Promise.reject(err), "/")).rejects.toBe(err);
      }),
    );
  });
});
