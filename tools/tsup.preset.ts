// Shared tsup preset for every published @shyftlabs/continuum-* package (spec 08 §5.3).
// Run from the package directory: tsup reads ./package.json and ./tsup.config.ts.
import { readFileSync } from "node:fs";
import type { Options } from "tsup";

interface PackageJson {
  version: string;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** Maps each export subpath's `./dist/<name>.js` to its source `src/<name>.ts`. */
function entriesFromExports(exportsMap: Record<string, unknown>): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(exportsMap)) {
    if (key === "./package.json") continue;
    const target = JSON.stringify(value).match(/\.\/dist\/([^"]+)\.js"/)?.[1];
    if (!target) throw new Error(`exports["${key}"] has no ./dist/<name>.js target`);
    entries[target] = `src/${target}.ts`;
  }
  return entries;
}

export function definePackageConfig(overrides: Options = {}): Options {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as PackageJson;
  return {
    entry: entriesFromExports(pkg.exports ?? { ".": "./dist/index.js" }),
    format: ["esm", "cjs"],
    dts: true,
    // No source maps: they were 59% of every tarball (sourcesContent included) and only map
    // readable, unminified dist/ back to src/, which is not published.
    sourcemap: false,
    clean: true,
    target: "node22",
    platform: "neutral",
    splitting: true,
    treeshake: true,
    external: [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})],
    define: { __CONTINUUM_VERSION__: JSON.stringify(pkg.version) },
    // __CONTINUUM_CJS__: true in the CommonJS build, so it loads sibling packages with `require` (one
    // module instance per process; `import()` from CJS would load their ESM build as a second copy).
    esbuildOptions(options, context) {
      options.define = { ...options.define, __CONTINUUM_CJS__: String(context.format === "cjs") };
    },
    ...overrides,
  };
}
