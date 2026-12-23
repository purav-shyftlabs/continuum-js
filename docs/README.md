# Continuum Documentation

Reference documentation for **Continuum**, the agent framework for JavaScript and TypeScript. It ships as
one npm package, `shyftlabs-continuum-ts`: the root entry re-exports the whole public API, and each part is
also importable on its own (`shyftlabs-continuum-ts/agent`, `shyftlabs-continuum-ts/tools`, ...).

> **Note**: every `ts` code block in these docs is type-checked against the real packages in CI
> (`pnpm docs:check`). Imports, option names, defaults and signatures match the source under
> `packages/*/src`. File names and section numbers match the Python docs, so a reference such as
> `tools.md §6.5` points at the same section in both repos.

---

## Where to start

If you've never used Continuum before, read in this order:

1. [`installation.md`](installation.md): Node 22 / Bun / Deno setup, packages, env vars,
   troubleshooting
2. [`agent.md`](agent.md): the `BaseAgent` / `AgentRunner` mental model; the most important file
3. [`llm.md`](llm.md): provider routing (direct provider SDKs), structured outputs with zod,
   context compression
4. [`tools.md`](tools.md): connecting MCP servers, function tools, tool-context capture, run artifacts
5. [`memory.md`](memory.md) and [`session.md`](session.md): persistent memory and conversation history
6. [`observability.md`](observability.md): tracing, metrics, error reporting
7. [`core.md`](core.md): the DI container, lifecycle, health checks, protocols, async context
8. [`temporal/`](temporal/getting-started.md): durable workflows with approval gates
9. [`GUIDE.md`](GUIDE.md): the developer guide (sessions, workflow session saving, memory management)

Coming from Python? Read [`migration-from-python.md`](migration-from-python.md) (name map, pydantic to
zod, decorators to wrappers) and [`interop.md`](interop.md) (running both SDKs against one Redis,
Temporal and Langfuse).

---

## Module index

| Python module | Package | Doc | What it gives you |
|---|---|---|---|
| `continuum` | `shyftlabs-continuum-ts` | this page | The whole public API in one import |
| `continuum.agent` | `shyftlabs-continuum-ts/agent` | [agent.md](agent.md) | `BaseAgent`, `AgentRunner`, 9 workflow patterns, handoffs |
| `continuum.llm` | `shyftlabs-continuum-ts/llm`, `shyftlabs-continuum-ts/llm-openai`, `shyftlabs-continuum-ts/llm-anthropic` | [llm.md](llm.md) | `LLMClient`, provider routing, structured outputs, compression |
| `continuum.llm.headroom` | `shyftlabs-continuum-ts/headroom` | [llm.md](llm.md) | Headroom compression through the sidecar |
| `continuum.memory` | `shyftlabs-continuum-ts/memory`, `shyftlabs-continuum-ts/memory-mem0` | [memory.md](memory.md) | mem0 + Qdrant/Milvus long-term memory; `IntelligentMemoryClient` |
| `continuum.session` | `shyftlabs-continuum-ts/session`, `shyftlabs-continuum-ts/session-redis` | [session.md](session.md) | Redis-backed conversation history (Upstash on edge) |
| `continuum.tools` | `shyftlabs-continuum-ts/tools` | [tools.md](tools.md) | MCP servers (Stdio/SSE/StreamableHTTP), `ToolExecutor`, artifacts |
| `continuum.system_one` | `shyftlabs-continuum-ts/system-one` | [system-one.md](system-one.md) | Typed-decision classifiers (Jev, OpenRouter, local NLI) that routing, loops, quality gates and tool approval can opt into |
| `continuum.observability` | `shyftlabs-continuum-ts/observability` | [observability.md](observability.md) | Langfuse tracing, metrics, error reporter |
| `continuum.agent.trace` | `shyftlabs-continuum-ts/trace` | [agent.md](agent.md) | Decision traces (schema v2), stores, fork and diff |
| `continuum.core` | `shyftlabs-continuum-ts/runtime` | [core.md](core.md) | `Container`, `OrchestratorLifecycle`, health checks |
| `continuum.connectors` | `shyftlabs-continuum-ts/connectors` | [connectors.md](connectors.md) | Redis, vector store, Temporal and Langfuse connectors |
| `continuum.temporal` | `shyftlabs-continuum-ts/temporal` | [temporal/](temporal/getting-started.md) | Durable workflows, approval gates |
| `continuum.evaluation` | `shyftlabs-continuum-ts/evaluation` | [features.md](features.md#evaluation) | `EvaluatorAgent`, datasets, DeepEval metrics |
| `continuum.cli` | `shyftlabs-continuum-ts/cli` | [installation.md](installation.md) | `continuum up/down/status/logs`, `continuum mcp …` |
| `continuum.config`, `protocols`, `exceptions`, `logging` | `shyftlabs-continuum-ts/core` | [core.md §5-§8](core.md) | Settings, protocols, exception hierarchy, logging, async context |

TS-only pages: [`runtime-support.md`](runtime-support.md) (Node/Bun/Deno/edge per package),
[`migration-from-python.md`](migration-from-python.md), [`interop.md`](interop.md),
[`frontend-streaming.md`](frontend-streaming.md) (SSE route handlers, `readAgentStream`, the React
`useAgent` hook, streamed structured output),
[`testing.md`](testing.md) (container injection, `shyftlabs-continuum-ts/system-one/testing`, cassettes), and
[`versioning.md`](versioning.md).

---

## Conventions

- **Async-first**: every public API that does I/O returns a Promise. ESM examples use top-level
  `await`. Python's few `*_sync` mirrors do not exist in TypeScript (JavaScript cannot block on a
  Promise); await the async method instead.
- **Direct provider SDKs**: Continuum calls `openai`, `@anthropic-ai/sdk`, and Gemini through its
  OpenAI-compatible endpoint (the `openai` SDK), as Python does. **No LiteLLM** anywhere. Importing
  `shyftlabs-continuum-ts` registers every provider; with the scoped packages they are optional peers,
  registered by importing `shyftlabs-continuum-ts/llm-openai/register` and
  `shyftlabs-continuum-ts/llm-anthropic/register`.
- **Provider routing by model prefix** (unchanged from Python): `gemini/...` → Gemini,
  `claude-…` / `anthropic/...` → Anthropic, everything else → OpenAI.
- **MCP-native tooling**: every tool is exposed via the Model Context Protocol
  (`@modelcontextprotocol/sdk`); in-process function tools are served the same way.
- **Three IDs that travel together**: `trace_id` (Langfuse), `session_id` (Redis), and `run_id`
  (mem0). The framework keeps them synchronized with `AsyncLocalStorage` (Python: `contextvars`); see
  [core.md §5](core.md).
- **camelCase API, snake_case wire**: options and methods are camelCase (`sessionHistoryTurns`,
  `getOrCreateSession`); everything stored or sent (Redis JSON, traces, event `data` keys, tool
  schemas) keeps Python's snake_case keys byte for byte. Configuration classes that mirror a Python
  settings model (`SessionConfig`, `MemoryConfig`) keep their snake_case fields.
- **`OPENAI_API_KEY` is required by default**: mem0's default embedder and fact-extraction LLM are
  OpenAI. Set the key; or switch `EMBEDDER_PROVIDER` to non-OpenAI for embeddings and route memory's
  LLM through the Smart Gateway (mem0's fact-extraction is reliably served only by OpenAI-family, so a
  bare non-OpenAI `MEMORY_LLM_MODEL` may fail); or disable memory entirely.

---

## Runnable example apps

The `playground/` tree holds end-to-end example apps, ported from the Python repo with the same routes,
ports and JSON keys (each is a private workspace package `shyftlabs-continuum-ts/playground-<app>`):

| Path | Demonstrates |
|---|---|
| `playground/data-label-clinic/` | Data-label enforcement: model routing, tool, memory and telemetry gates; MCP server trust, memory provenance, human and System One tool approval |
| `playground/decision-trace-timetravel/` | A month-end close in all 9 multi-agent patterns plus handoff; forking a decision trace |
| `playground/gateway-local-shop/` | One shop agent over `MCPServerStreamableHttp` against a local MCP shop, through the Smart Gateway or a direct provider |
| `playground/gateway-multi-agent-shop/` | Every workflow mode through the Smart Gateway, with per-agent `gatewayMode` tiers |
| `playground/headroom-compression-incident-desk/` | An on-call copilot that exercises every Headroom path (compression and CCR retrieval) |
| `playground/temporal-leadflow/` | Lead discovery and outreach on Temporal: parallel agents, structured output, a human approval step, a handoff with return to parent |
| `playground/frontend/commerce-chat/` | A React chat UI that renders widgets from `runArtifacts` |

The Python docs listed `sdk_feature_test`, `memory-modes-demo`, `commerce-chat`, `fetch-agent` and
`assortment` here; none of them exist in Python 2.1.0, so they are not listed.

---

## Working with coding agents

[`../AGENTS.md`](../AGENTS.md) is the knowledge pack for coding agents working in this repository.
The TypeScript repo keeps agent instructions in that one file only; it ships no assistant-specific
configuration files or folders.

---

## Historical notes not ported

The Python repo's `docs/update-docs/` pages (memory-issue analysis, tool-attention and Orla update notes,
branch comparison) are engineering history about the Python code. Read them in the
[Python repo](https://github.com/shyftlabs/continuum/tree/main/docs/update-docs).

---

## Out-of-date references in legacy material

If you stumble across older docs, READMEs, or example code (Python or TypeScript) that mention any of
the following, they are stale:

- **LiteLLM**: removed in framework commit `657607a`. Use `LLMClient` with direct provider SDKs.
- **`sessionClient.addMessage(sessionId, { role, content })` taken as separate `role` / `content`
  arguments** (Python `add_message(session_id, role=..., content=...)`): the real signature is
  `addMessage(sessionId, message)` with a `ChatMessage` object, plus an options object.
- **`createRouterAgent` with a `Route({ target })`** (Python `Route(target=...)`): the field is
  `new Route({ agentName, description })` (Python `Route(agent_name=..., description=...)`).
- **`memoryClient.add(text, { userId })`**: works, but `add()` accepts a string, an array of strings,
  OR an array of `{ role, content }` messages; the messages form is the recommended path.
- **`transfer_to_<target>`** as the handoff tool name: the real prefix is `handoff_to_<target>`.
