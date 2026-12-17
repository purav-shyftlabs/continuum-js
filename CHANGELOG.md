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

## [Unreleased]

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
