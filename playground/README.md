# Playground

End-to-end example apps, ported from `playground/` in Continuum for Python 2.1.0 with the same routes,
ports and JSON keys. Each app is a private workspace package `@shyftlabs/continuum-playground-<app>` and is never
published. Conventions for app authors are in [`_shared/README.md`](_shared/README.md).

## Before you run an app

```bash
pnpm install
pnpm build            # apps import @shyftlabs/continuum-* from dist at runtime
continuum up          # Redis, Qdrant, Langfuse (`continuum up full` adds Temporal and Milvus)
```

Settings come from the repo-root `.env` (same names as Python's `.env.template`). Each app loads it with
`node --import` before any `@shyftlabs/continuum-*` module, and the file wins over shell exports, as Python's
`load_dotenv(override=True)` does. The apps run on Node 22.18+ type stripping, so there is no build step
for app code. Start each process in its own terminal from the app's folder, or from the repo root with
`pnpm --filter @shyftlabs/continuum-playground-<app> <script>`.

## Apps

| App | Shows | Run (terminal by terminal) | UI |
|---|---|---|---|
| [`gateway-local-shop/`](gateway-local-shop/) | One shop agent over `MCPServerStreamableHttp` against a local MCP shop, through the Smart Gateway or a direct provider. **Start here** if you are new: it is the smallest app that has a server, an agent and a UI. | `pnpm server` (MCP :8888; `pnpm server:sse` for SSE on :8889), then `pnpm web` or `pnpm cli` | http://localhost:8081 |
| [`gateway-multi-agent-shop/`](gateway-multi-agent-shop/) | All 14 workflow modes through the Smart Gateway, with per-agent `gatewayMode` tiers and the System One seams | `pnpm server` (MCP :8890), then `pnpm web` or `pnpm cli -- --mode <mode>` | http://localhost:8082 |
| [`decision-trace-timetravel/`](decision-trace-timetravel/) | A month-end close in all 9 multi-agent patterns plus handoff; forking a decision trace | `pnpm server` (MCP :8896), then `pnpm web` | http://localhost:8087 |
| [`headroom-compression-incident-desk/`](headroom-compression-incident-desk/) | An on-call copilot that exercises every Headroom path (compression and CCR retrieval) | the Headroom sidecar on :8787 (a Python tool), `pnpm server` (MCP :8921), then `pnpm web` | http://localhost:8920 |
| [`data-label-clinic/`](data-label-clinic/) | Data-label enforcement: model routing, tool, memory and telemetry gates; MCP server trust, memory provenance, human and System One tool approval | `pnpm server` (clinic MCP :8911), `pnpm server:pharmacy` (pharmacy MCP :8912), then `pnpm web` | http://localhost:8910 |
| [`temporal-leadflow/`](temporal-leadflow/) | Lead discovery and outreach on Temporal: parallel agents, structured output, a human approval step, a handoff with return to parent | `continuum up full`, then `pnpm web` (starts the worker on task queue `leadflow`) | http://localhost:8085 |
| [`frontend/commerce-chat/`](frontend/commerce-chat/) | A React chat UI (Vite, Tailwind, shadcn) that renders Apps-SDK-style widgets from `run_artifacts` | `pnpm dev` | http://localhost:8090 |

The exact script names are in each app's `package.json`; an app's own README, where it has one, covers
its environment variables and walkthroughs.

### Tests and live scripts

- `pnpm test:playground` runs every app's vitest files; `pnpm --filter @shyftlabs/continuum-playground-<app> test`
  runs one app. The default `pnpm test` does not run them, as in Python.
- `scripts/*.live.ts` in an app need running servers and real provider keys (Python named these
  `*_test.py`). Run them with `node --import ../_shared/load-env.ts scripts/<name>.live.ts`.

## commerce-chat

`frontend/commerce-chat/` is moved from the Python repo as it was, apart from what the workspace needs:

- Package name `@shyftlabs/continuum-playground-commerce-chat`, exact dependency pins taken from the Python
  `package-lock.json`, and the workspace `pnpm-lock.yaml` in place of its own `package-lock.json`.
- `framer-motion` is pinned to 12.43.0 instead of 12.23.26: under the pins of its open ranges,
  12.23.26 resolves a newer `motion-dom` that no longer exports what it imports, and `vite build` fails.
- `src/lib/utils.ts` (the stock shadcn `cn` helper) is restored. The Python repo's `.gitignore` ignores
  every `lib/` folder, so the file never reached it and the app did not build.

It keeps its own tooling (`pnpm build` = `tsc -b && vite build`, `pnpm lint` = ESLint), so the SDK's
Biome config and root `tsc -b` leave it out. Its ESLint config reports issues in the moved code
(`no-explicit-any`, `react-refresh/only-export-components`); they are left as they were in Python.

**Backend.** The app calls `VITE_API_URL` (default `http://localhost:8088`): `/chat`, `/chat/stream`,
`/info`, `/memory/info`, `/session/new` and `DELETE /session` (see `public/agents.json`). The backend it
was written for, `playground/commerce-chat/`, no longer exists in the Python repo, so the frontend has no
server in either SDK. Wiring it to `gateway-local-shop` waits on an owner decision.

## Not ported

- `frontend/assortment/` (a Next.js + shadcn starter page with no Continuum code; its backend no longer
  exists) is dropped, as spec 08 §7.8 recommends. This is a default the owner may reverse.
- The playgrounds the Python docs list but Python 2.1.0 does not contain (`memory-modes-demo`,
  `sdk_feature_test`, `fetch-agent`, `commerce-chat` as a backend, `assortment` as a backend) do not
  exist here either.
