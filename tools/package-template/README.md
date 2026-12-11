# Package template

Copy this folder to `packages/<name>/` for a new `@shyftlabs/continuum-<name>` package (spec 08 §5.3):

1. Replace `__name__` and `__description__` in `package.json`.
2. Add `{ "path": "packages/<name>" }` to the root `tsconfig.json` references.
3. Each extra export subpath `./x` maps to `./dist/x.js` and `src/x.ts`; the tsup preset reads entries
   from the exports map. Also add it to `typesVersions["*"]` as `"x": ["./dist/x.d.cts"]`, or
   `attw --pack` fails on node10 resolution.
4. Packages that need Node APIs (cli, connectors, temporal) pass `{ platform: "node" }` to
   `definePackageConfig` in `tsup.config.ts`, and keep `"types": ["node"]` in `tsconfig.json`; edge-safe
   packages may drop `node` from `types` for `src/`.
5. `pnpm install`, then `pnpm --filter @shyftlabs/continuum-<name> build` and `pnpm exec publint --strict` /
   `pnpm exec attw --pack .` from the package folder.
