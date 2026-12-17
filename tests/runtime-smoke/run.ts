// Runtime smoke (spec 08 §5.3): every published package's built entry points load through ESM import
// and CJS require on the current runtime. Needs `pnpm build` first.
// Run: node tests/runtime-smoke/run.ts | bun --tsconfig-override=tsconfig.json tests/runtime-smoke/run.ts
//      | deno run -A tests/runtime-smoke/run.ts
// (Bun applies the packages' tsconfig "paths" to dist/ too; the override keeps it on dist/.)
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
// Entry points whose CJS build cannot be required by design: the documented default runner is
// vitest, and vitest throws when it is loaded through require().
const ESM_ONLY: Record<string, string> = {
  "shyftlabs-continuum-ts/system-one/testing": "imports vitest, which refuses require()",
};
const packages = fileURLToPath(new URL("../../packages", import.meta.url));
const failures: string[] = [];

for (const dir of readdirSync(packages).sort()) {
  const pkgDir = join(packages, dir);
  const manifest = join(pkgDir, "package.json");
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.private) continue;
  const require = createRequire(manifest);
  // Entries listed in package.json "sideEffects" (e.g. `/register`) may export nothing.
  const sideEffects = new Set<string>(Array.isArray(pkg.sideEffects) ? pkg.sideEffects : []);
  for (const [subpath, target] of Object.entries(pkg.exports as Record<string, unknown>)) {
    if (typeof target === "string") continue; // "./package.json"
    const { import: esm, require: cjs } = target as Conditions;
    const label = `${pkg.name}${subpath.slice(1)}`;
    const esmOnly = ESM_ONLY[label];
    try {
      const fromEsm = await import(pathToFileURL(join(pkgDir, esm.default)).href);
      const loaded: [string, Record<string, unknown>, string][] = [["ESM", fromEsm, esm.default]];
      if (!esmOnly) loaded.push(["CJS", require(join(pkgDir, cjs.default)), cjs.default]);
      for (const [kind, mod, file] of loaded) {
        if (Object.keys(mod).length === 0 && !sideEffects.has(file)) {
          throw new Error(`${kind} build exports nothing`);
        }
        if (subpath === "." && mod.VERSION !== pkg.version) {
          throw new Error(`${kind} VERSION ${mod.VERSION} is not package.json's ${pkg.version}`);
        }
      }
      const how = esmOnly ? `ESM import (CJS skipped: ${esmOnly})` : "ESM import and CJS require";
      console.log(`ok   ${label}: ${how} (${runtime})`);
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
