# Changelog

All notable changes to Continuum for TypeScript are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and Continuum adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries come from changesets (`pnpm changeset`). Each changeset summary starts with a section tag
(`[Security]`, `[Added]`, `[Changed]`, `[Fixed]`, `[Deprecated]`, `[Removed]`, `[Known limits]`), and the
release groups them here under `## [x.y.z] — YYYY-MM-DD`. Breaking entries carry the `BREAKING:` prefix.
Per-package changelogs live in each package's `CHANGELOG.md`.

History before the TS port: see the Python
[CHANGELOG](https://github.com/shyftlabs/continuum/blob/main/CHANGELOG.md) (0.2.0 → 2.1.0). This
changelog starts with the port of Python Continuum 2.1.0.

## [0.1.2] — 2026-12-23

### Added

- Images and files in messages (TS-only): a user message's `content` can be a list of `text`,
  `image` (https URL, data URL or base64) and `file` (PDF) parts, and `runner.run` takes a part
  list as input. OpenAI, Gemini and Anthropic each get their own wire form. Parts are validated
  before any request (`InvalidContentPartError`), their text goes through prompt-injection
  screening and input scanners, token counts use a fixed estimate per image or file, and media is
  replaced by a placeholder in logs, Langfuse spans, handoff summaries and long-term memory.
  String content is unchanged on the wire.
- `reasoningEffort` (`"minimal" | "low" | "medium" | "high"`) on `BaseAgent` and `LLMConfig`: sent
  as `reasoning_effort` to OpenAI, Gemini and the Smart Gateway (one retry without it for a model
  that rejects it), and as extended thinking to Anthropic. Invalid values throw `ConfigurationError`.
- Pause and resume without Temporal (TS-only): with `AgentConfig({ interruptOnDefer: true })` a
  deferred tool approval ends `run()` with `response.interrupted`, the pending calls and a plain
  JSON `response.runState`; `runner.resume(agent, state, decisions)` continues it later, in any
  process. `runStream()` pauses the same way (RUN_END `interruptions`) and
  `runner.resumeStream(...)` continues it as a stream. Only an explicit `approved: true` runs a
  call; a state is resumed at most once. With `RunnerConfig.runStateSecret` (env
  `CONTINUUM_RUN_STATE_SECRET`) the paused state is signed (HMAC-SHA256) and a changed or unsigned
  state is refused; with `persistState`, a Redis claim makes "resumed once" atomic across processes.
- Frontend streaming (TS-only): `toResponse(runner.runStream(...))` returns a web-standard
  Server-Sent Events response; `shyftlabs-continuum-ts/react/client` has `readAgentStream` and
  `partialObjects` (typed partial structured output while it streams), and
  `shyftlabs-continuum-ts/react` has the `useAgent` hook (`react` is an optional peer). The hook
  works in any React app (no Next.js needed): `send()` takes text or image and file parts, and
  `resume(decisions)` answers a run paused for approval. `pipeToNodeResponse` serves the stream
  from Express or `node:http`; `onPause` keeps a paused run's state on the server.

### Fixed

- Next.js edge runtime with webpack: the agent entry no longer pulls Node-only modules into the
  edge bundle (the MCP stdio transport and `ioredis` are skipped on edge builds; `fs`, `os`, `path`
  and `net` load on first use through `process.getBuiltinModule`), so an edge route builds with
  webpack as well as Turbopack.
- Long-term memory on a fresh install: `@qdrant/js-client-rest` is pinned to `~1.18.0`. Versions
  1.19 and later removed the `search()` call mem0ai 3.3.1 uses, so every memory read and write
  failed with `this.client.search is not a function`.
- mem0 starts on Bun and Deno: its SQLite history store (`better-sqlite3`, a Node addon) failed to
  load there, so memory was unavailable. Those runtimes keep the history in memory instead
  (`history()` is not persisted across restarts).
- mem0's memory extraction now honors `OPENAI_BASE_URL` (else `OPENAI_API_BASE`), as Python's mem0
  does, instead of always calling api.openai.com.

### Known limits

- Only `SequentialAgent` steps pause for approval; other workflow agents and nested workflows keep
  the APPROVAL PENDING reply (calls inside a handoff target pause the whole run).
- Streamed partial objects re-parse the text on each delta (fine up to tens of KB).
- Image and file token counts are flat estimates; sessions store media as sent.

## [0.1.1] — 2026-12-17

### Fixed

- Next.js and Vercel: the package now works when bundled by webpack or Turbopack and when deployed
  with only the files the build traced. The OpenAI and Anthropic SDKs, `ioredis` and the token
  counter's rank tables fall back to an import bundlers and deploy tracers follow, while plain Node
  keeps loading them on demand. Digests use the runtime's own crypto (`@noble/hashes` on edge).
- Bundlers no longer drop the container start-up and provider registration on the root import.
- A missing optional peer (Temporal client, Milvus, transformers.js) no longer fails a Turbopack build.
- Types resolve under TypeScript's `"moduleResolution": "node"` (the default in many Next.js apps).

### Added

- `prepareTokenizer(model)` (`shyftlabs-continuum-ts/llm`): await it before a synchronous
  `countTokens` in a bundled app; the LLM client already does.

## [0.1.0] — 2026-12-17

First public release, published as one package: `npm install shyftlabs-continuum-ts`.

- Agents and workflows: `BaseAgent` and `AgentRunner` with hooks, zod structured outputs, streaming,
  handoffs and nine multi-agent patterns.
- Models: OpenAI, Anthropic and Gemini, routed by model name, with fallback and Smart Inference.
- Memory and sessions: mem0 on Qdrant or Milvus, Redis sessions, multi-tenant scopes.
- Tools: MCP over stdio, SSE and streamable HTTP, local function tools, tool approval.
- Durable workflows on Temporal with approval gates (`shyftlabs-continuum-ts/temporal`).
- Observability and evaluation: Langfuse tracing, metrics, decision traces, golden datasets.
- Every part is also importable on its own (`shyftlabs-continuum-ts/agent`, `/tools`, ...), and the
  package installs the `continuum` command.

### Development history

### Added
- Monorepo skeleton: pnpm workspace, strict TypeScript, Biome, tsup (ESM + CJS), Vitest, changesets
  (pre mode `alpha`), typedoc, and an empty `@shyftlabs/continuum-core` package.
- Port of Python Continuum 2.1.0, wire-compatible with it: `@shyftlabs/continuum-` `core`, `runtime`,
  `llm`, `llm-openai`, `llm-anthropic`, `headroom`, `memory`, `memory-mem0`, `session`, `session-redis`,
  `observability`, `trace`, `tools`, `connectors`, `system-one`, `temporal`, `agent`, `cli`,
  `evaluation`, and the umbrella `shyftlabs-continuum-ts`.
- `shyftlabs-continuum-ts` is the one-install package (as `pip install shyftlabs-continuum`): it brings the
  providers, Redis sessions, mem0 and the SDKs of Python's base install, and importing it registers them.
- Docs: root README, `docs/` index, developer guide, installation, core, features and versioning pages.

### Known limits
- The Laya System One backends (`laya:`, `laya-mlx:`) and Headroom's in-process mode are not ported.
- RAGAS has no JS port: `RagasEvaluator` maps its metrics to deepeval metrics, so scores differ.
