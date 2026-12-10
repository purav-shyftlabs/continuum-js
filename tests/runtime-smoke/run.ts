// Runtime smoke (spec 08 §5.3): every published package's built entry points load through ESM import
// and CJS require on the current runtime. Needs `pnpm build` first.
// Run: node tests/runtime-smoke/run.ts | bun tests/runtime-smoke/run.ts | deno run -A tests/runtime-smoke/run.ts
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface Conditions {
  import: { default: string };
  require: { default: string };
}

const runtime =
  "Deno" in globalThis ? "deno" : "Bun" in globalThis ? "bun" : `node ${process.versions.node}`;
const packages = fileURLToPath(new URL("../../packages", import.meta.url));
const failures: string[] = [];

for (const dir of readdirSync(packages).sort()) {
  const pkgDir = join(packages, dir);
  const manifest = join(pkgDir, "package.json");
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.private) continue;
  const require = createRequire(manifest);
  for (const [subpath, target] of Object.entries(pkg.exports as Record<string, unknown>)) {
    if (typeof target === "string") continue; // "./package.json"
    const { import: esm, require: cjs } = target as Conditions;
    const label = `${pkg.name}${subpath.slice(1)}`;
    try {
      const fromEsm = await import(pathToFileURL(join(pkgDir, esm.default)).href);
      const fromCjs = require(join(pkgDir, cjs.default));
      for (const [kind, mod] of [
        ["ESM", fromEsm],
        ["CJS", fromCjs],
      ] as const) {
        if (Object.keys(mod).length === 0) throw new Error(`${kind} build exports nothing`);
        if (subpath === "." && mod.VERSION !== pkg.version) {
          throw new Error(`${kind} VERSION ${mod.VERSION} is not package.json's ${pkg.version}`);
        }
      }
      console.log(`ok   ${label}: ESM import and CJS require (${runtime})`);
    } catch (e) {
      failures.push(`${label}: ${(e as Error).message}`);
      console.error(`FAIL ${label}: ${(e as Error).message}`);
    }
  }
}

if (failures.length) {
  console.error(`runtime smoke failed on ${runtime}; run \`pnpm build\` first if dist/ is missing`);
  process.exit(1);
}
