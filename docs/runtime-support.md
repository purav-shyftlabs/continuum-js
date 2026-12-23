# Runtime support

Which JavaScript runtimes each `@shyftlabs/continuum-*` package runs on, which optional peer dependencies
turn each feature on, and what the TypeScript port does not cover. This page has no Python
counterpart: Continuum for Python runs on CPython 3.13 only.

---

## 1 · What is tested

| Runtime | Version in CI | What runs |
|---|---|---|
| Node.js | 22 and 24 (`engines: node >= 22.12`) | lint, typecheck, unit + conformance tests, e2e on recorded cassettes; integration suites against real services nightly |
| Bun | 1.4.5 | unit tests, runtime smoke |
| Deno | 2.9.8 (`npm:` specifiers) | unit tests, runtime smoke |
| Edge (Cloudflare Workers, Vercel Edge, Deno Deploy) | **not tested** | — |

*Runtime smoke* (`tests/runtime-smoke/run.ts`) loads every published entry point of every package
through ESM `import` and CJS `require` and checks its exports. Every package ships ESM and CJS
builds with type declarations.

---

## 2 · Package matrix

✅ supported and tested · ⚠️ loads, with the limits in the Notes column · ❌ not supported ·
**edge?** means no Node built-in is imported anywhere in the entry's dependency graph, so it is
*designed* to load on edge runtimes; no edge runtime runs in CI.

| Package | Node | Bun | Deno | Edge | Optional peers | Notes |
|---|---|---|---|---|---|---|
| `shyftlabs-continuum-ts/core` | ✅ | ✅ | ✅ | edge? | — | Platform-neutral by rule. Without `AsyncLocalStorage` (browsers) the context variables fall back to a synchronous stack that is not safe across concurrent awaits |
| `shyftlabs-continuum-ts/observability` | ✅ | ✅ | ✅ | edge? | `langfuse` | The JSON-file and StatsD metrics exporters load `node:fs` / `node:dgram` on first use (Node, Bun, Deno only) |
| `shyftlabs-continuum-ts/llm` | ✅ | ✅ | ✅ | edge? | `shyftlabs-continuum-ts/headroom` | `./tokenizer` (js-tiktoken) is a separate lazy entry |
| `shyftlabs-continuum-ts/llm-openai` | ✅ | ✅ | ✅ | edge? | `openai` | OpenAI, Azure, Gemini (OpenAI-compatible endpoint), Smart Gateway. The timing probe needs a file system and turns itself off without one |
| `shyftlabs-continuum-ts/llm-anthropic` | ✅ | ✅ | ✅ | edge? | `@anthropic-ai/sdk` | |
| `shyftlabs-continuum-ts/headroom` | ✅ | ✅ | ✅ | edge? | — | Talks to the Headroom **sidecar** over HTTP only |
| `shyftlabs-continuum-ts/session` | ✅ | ✅ | ✅ | edge? | `@temporalio/activity` | In-memory provider included |
| `shyftlabs-continuum-ts/session-redis` | ✅ | ✅ | ✅ | `./upstash`: edge? · root: ❌ | `ioredis`, `@upstash/redis` | The root (ioredis) entry reads TLS files through `shyftlabs-continuum-ts/connectors`; use `./upstash` (Redis over HTTPS) on edge |
| `shyftlabs-continuum-ts/trace` | ✅ | ✅ | ✅ | edge? | `ioredis` | Null and in-memory stores need no peer |
| `shyftlabs-continuum-ts/system-one` | ✅ | ✅ | ✅ | edge? (root, `./backends/jev`) | `@huggingface/transformers`, `vitest` | `./backends/local-nli` runs transformers.js (ONNX) and is exercised on Node only. `./testing` needs a test runner |
| `shyftlabs-continuum-ts/tools` | ✅ | ✅ | ✅ | ❌ | `@modelcontextprotocol/sdk` | The root re-exports the pin-file store (`node:fs`). Stdio MCP servers spawn processes, which Deno allows only with `--allow-run` |
| `shyftlabs-continuum-ts/memory` | ✅ | ✅ | ✅ | ❌ | — | Its config creates the local history directory with `node:fs` |
| `shyftlabs-continuum-ts/memory-mem0` | ✅ | ✅ | ✅ | ❌ | `mem0ai` | Live mem0 + Qdrant runs on Node, Bun and Deno. On Bun and Deno the memory history (`history()`) is kept in memory, not in SQLite: `better-sqlite3` is a Node addon |
| `shyftlabs-continuum-ts/connectors` | ✅ | ✅ | ✅ | ❌ | `ioredis`, `@qdrant/js-client-rest`, `@temporalio/client`, `langfuse` | |
| `shyftlabs-continuum-ts/runtime` | ✅ | ✅ | ✅ | ❌ | `ioredis`, `@qdrant/js-client-rest`, `@temporalio/client`, `shyftlabs-continuum-ts/temporal` | Signal handlers use `process.on` when it exists (Node, Bun) and Deno's own API otherwise |
| `shyftlabs-continuum-ts/agent` | ✅ | ✅ | ✅ | ❌ | `ioredis` | Depends on tools and memory |
| `shyftlabs-continuum-ts/temporal` | ✅ | ⚠️ | ⚠️ | `./types`: edge? · root: ❌ | `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow`, `@temporalio/activity` | **The worker is Node only** (Temporal's native core). `./types` (models, config, registry) works everywhere |
| `shyftlabs-continuum-ts/evaluation` | ✅ | ⚠️ | ⚠️ | ❌ | `deepeval`, `openai` | DeepEval TS needs Node ≥ 22; the report and Postgres helpers use `node:fs` |
| `shyftlabs-continuum-ts/cli` | ✅ | ⚠️ | ⚠️ | ❌ | `@modelcontextprotocol/sdk` | Drives `docker compose`; run it with Node (`npx continuum`) |
| `shyftlabs-continuum-ts` | ✅ | ✅ | ✅ | ❌ | `@temporalio/*` for `./temporal` | The umbrella; import subpackages directly for edge builds |

⚠️ rows load on Bun and Deno (runtime smoke passes), but the feature's live path is only run on Node.

---

## 3 · Optional peers

Optional integrations are optional peer dependencies, as optional extras are in Python. Install only
what you use:

| Feature | Python extra | Install |
|---|---|---|
| OpenAI / Azure / Gemini / Smart Gateway | (core) | `pnpm add shyftlabs-continuum-ts ` |
| Anthropic | (core) | `pnpm add shyftlabs-continuum-ts ` |
| Redis sessions | (core) | `pnpm add shyftlabs-continuum-ts ` |
| Redis sessions on edge | — | `pnpm add shyftlabs-continuum-ts @upstash/redis` |
| mem0 long-term memory | (core) | `pnpm add shyftlabs-continuum-ts ` |
| Langfuse tracing | (core) | `pnpm add langfuse` |
| MCP tools | (core) | `pnpm add @modelcontextprotocol/sdk` |
| Temporal | `[temporal]` | `pnpm add @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity` |
| Local NLI System One backend | `[embeddings]` | `pnpm add @huggingface/transformers` |
| Evaluation (DeepEval metrics) | `[eval]` | `pnpm add shyftlabs-continuum-ts deepeval` |

Python lists mem0, Redis, Langfuse and MCP as core dependencies; in TS they are optional peers too,
so an app that does not use them does not install them. Packages that use an integration only on some
paths (connectors, runtime, health checks, metrics exporters) import its peer on first use and fail
there with a message that names the package. Integration packages (`llm-openai`, `llm-anthropic`,
`memory-mem0`, the Temporal runtime entry) need their peer installed to load.

---

## 4 · Known gaps

| Python feature | TypeScript status |
|---|---|
| Laya System One backend | Out of scope for this port; not shipped |
| Laya MLX backend (`laya-mlx`) | Not available: Apple MLX has no JavaScript runtime |
| Local NLI backend | Ported on transformers.js with ONNX weights (`Xenova/nli-deberta-v3-small` mirror); scores can differ slightly from sentence-transformers. Model ids without ONNX weights raise `SystemOneNotConfiguredError` |
| Headroom in-process compression | Sidecar HTTP mode only (in-process mode is a Python library) |
| DeepEval Synthesizer (golden dataset generation) | Not in DeepEval TS yet |
| RAGAS metrics | No JS RAGAS exists; rebuilt on DeepEval TS metrics |
| `*_sync` methods (memory, LLM client) | Dropped: JavaScript cannot block on a promise |
| Temporal worker on Bun / Deno | Not supported; clients and payload types only |
| Python and TS workers on one task queue | Not supported (see [`interop.md`](interop.md)) |

---

## Gotchas

- **`engines` says Node ≥ 22.12.** The packages rely on `process.getBuiltinModule` and
  `process.loadEnvFile`; older Node lines are not tested.
- **Deno needs permissions.** Network access for providers and Redis, `--allow-env` for settings,
  `--allow-read` for `.env`, `--allow-run` for stdio MCP servers and the CLI.
- **`.env` loading differs per runtime.** Node uses `process.loadEnvFile` (never overrides variables
  already set, no `${VAR}` interpolation), Bun loads `.env` itself, Deno needs `--env-file`.
- **Edge builds: import the narrow entries.** `shyftlabs-continuum-ts` pulls in the Node-only packages;
  edge code imports `shyftlabs-continuum-ts/core`, `shyftlabs-continuum-ts/llm`, `shyftlabs-continuum-ts/session`,
  `shyftlabs-continuum-ts/session-redis/upstash` and so on directly.
