# playground/_shared

Shared pieces for the playground apps (spec 08 §7.0). Private workspace package
`@shyftlabs/continuum-playground-shared`; never published.

- `env.ts`: `loadEnv(envPath = <repo>/.env, clear = STALE_VARS)`. It parses the repo-root `.env` with
  `node:util` `parseEnv` and assigns over `process.env`, so the file wins over shell exports (like
  Python's `load_dotenv(override=True)`; Node's `process.loadEnvFile` does not override). It then
  deletes each var in `clear` that the file does not set. The default `STALE_VARS` are
  `SMART_GATEWAY_URL`, `SMART_GATEWAY_API_KEY`, `SMART_GATEWAY_DEFAULT_MODE`, `EMBEDDER_API_BASE`
  and `EMBEDDER_API_KEY`. A missing `.env` is fine.
- `load-env.ts`: the side-effect entry that calls `loadEnv()`. Load it with `node --import` so it runs
  before any `@shyftlabs/continuum-*` module reads settings.
- `providers.ts`: the side-effect entry that registers the Redis session and mem0 memory providers
  (Python's `import continuum` does this implicitly). Import it from every runnable entry point (web,
  cli, live scripts), not from modules the tests load.
- `fastapi-422.ts`: `fastapiDetail(issues, target, input)` turns zod issues into FastAPI's 422
  `detail` items; checked against golden bodies from real FastAPI (`test/fixtures/`).
- `tsconfig.playground.json`: the tsconfig every app extends.

## Conventions for an app at `playground/<app>/`

**Package.** `playground/<app>/package.json`:

```json
{
  "name": "@shyftlabs/continuum-playground-<app>",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "license": "Apache-2.0",
  "scripts": {
    "server": "node --import ../_shared/load-env.ts src/server.ts",
    "web": "node --import ../_shared/load-env.ts src/web.ts",
    "cli": "node --import ../_shared/load-env.ts src/cli.ts",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "cd ../.. && vitest run --project playground playground/<app>/"
  },
  "dependencies": {
    "@shyftlabs/continuum-agent": "workspace:*",
    "hono": "catalog:playground",
    "@hono/node-server": "catalog:playground",
    "@hono/zod-validator": "catalog:playground",
    "@modelcontextprotocol/sdk": "catalog:playground",
    "zod": "catalog:playground"
  },
  "devDependencies": { "@types/node": "22.20.7", "vitest": "5.1.2" }
}
```

Keep only the scripts and dependencies the app uses. The `@shyftlabs/continuum-playground-*` name keeps
it out of the release set (`.changeset/config.json` ignores it), and `private: true` blocks
publishing.

**Pinned dependencies.** The `playground` catalog in `pnpm-workspace.yaml` pins `hono` 4.13.22,
`@hono/node-server` 2.1.11, `@hono/zod-validator` 0.9.1, `@modelcontextprotocol/sdk` 1.32.2 and
`zod` 3.25.76. `@hono/zod-validator` needs zod ^3.25, so the apps use 3.25.76, not the SDK's 3.23.8.
Depend on these as `"catalog:playground"`; don't add a version of your own.

**App-specific env vars.** If an app clears a different list (Python's headroom desk also clears
`HEADROOM_ENABLED`; gateway-local-shop clears nothing), write a `src/config.ts` that calls
`loadEnv(undefined, [...])` from `../../_shared/env.ts`. Pass that file to `--import` in place of
`load-env.ts`.

**Code.** App code runs with Node type stripping (Node 22.18+), so use erasable syntax only: no
enums, namespaces or parameter properties. `erasableSyntaxOnly` enforces this. Relative imports
include the `.ts` extension. Import shared code by relative path (`../../_shared/env.ts`), not by
package name, because the vitest alias maps every `@shyftlabs/continuum-<name>` to `packages/<name>/src`. At
runtime `@shyftlabs/continuum-*` resolves to `dist`, so run `pnpm build` once before you start an app.

**tsconfig.** `playground/<app>/tsconfig.json`:

```json
{ "extends": "../_shared/tsconfig.playground.json", "include": ["src", "test", "scripts"] }
```

The base maps every `@shyftlabs/continuum-*` import (and each subpath export) to the package's `src`, so
type-checking does not need a build. Add `{ "path": "playground/<app>" }` to the root `tsconfig.json`
`references` (one additive line) so `pnpm typecheck` covers the app. Biome already lints
`playground/**`.

**Tests.** Put vitest files at `playground/<app>/test/*.test.ts`. They belong to the vitest project
`playground` in the root `vitest.config.ts`, which the default `pnpm test` (unit + conformance)
does not run. Run them with:

```bash
pnpm --filter @shyftlabs/continuum-playground-<app> test   # one app
pnpm test:playground                             # every app
```

Live demo scripts go in `scripts/*.live.ts`. They are type-checked but are not vitest files.
