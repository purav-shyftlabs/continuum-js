<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/shyftlabs/continuum/main/docs/assets/continuum-logo-dark.png" />
  <img src="https://raw.githubusercontent.com/shyftlabs/continuum/main/docs/assets/continuum-logo.png" alt="Continuum" width="460" />
</picture>

##### by **[ShyftLabs](https://shyftlabs.io/)**

### The agent runtime for builders who ship, now in TypeScript.

Build, run, and deploy reliable AI agents at enterprise scale: multi-LLM routing, persistent memory, MCP-native tools, durable workflows, and full observability, out of the box.

<br />

[![Node 22+](https://img.shields.io/badge/node-22.12+-0a0a0a.svg?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-Apache_2.0-0a0a0a.svg?style=for-the-badge)](LICENSE)
[![npm version](https://img.shields.io/npm/v/shyftlabs-continuum?style=for-the-badge&color=0a0a0a&label=npm)](https://www.npmjs.com/package/shyftlabs-continuum)

[![Wire-compatible with Python continuum 2.1](https://img.shields.io/badge/wire--compatible-python%20continuum%202.1-blue)](docs/versioning.md)
[![CI](https://img.shields.io/github/actions/workflow/status/shyftlabs/continuum-ts/ci.yml?branch=main&label=CI&logo=github)](https://github.com/shyftlabs/continuum-ts/actions/workflows/ci.yml)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Code of Conduct](https://img.shields.io/badge/code%20of%20conduct-v2.1-ff69b4.svg)](CODE_OF_CONDUCT.md)

[**Documentation**](docs/README.md) · [**Quick start**](#quick-start) · [**Configuration**](#configuring-continuum) · [**Components**](#components) · [**Examples**](#examples) · [**Contributing**](CONTRIBUTING.md)

</div>

---

**Continuum for TypeScript** is the native TypeScript port of [Continuum for Python](https://github.com/shyftlabs/continuum) **v2.1.0**, at full feature parity. It unifies a typed agent core with cost-aware multi-model inference, stateful long- and short-term memory, standards-based tool calling, durable execution, and end-to-end observability, all behind one small, composable, type-safe API.

> **Status: pre-release (`2.1.0-alpha.N`).** Packages are published as `2.1.0-alpha.N` until the parity
> check and the conformance drift job are both green; then the line moves to `2.1.0`
> ([versioning](docs/versioning.md)).

## Features

- **Agentic core and orchestration**: a strongly typed agent primitive with full lifecycle hooks, schema-validated structured outputs (zod), and nine composable multi-agent patterns (sequential, parallel, loop, routing, planning, reflection, debate, scatter, supervised).
- **Smart Inference**: cost-aware inference routing that classifies every request by complexity and dispatches it to the cheapest capable model, with cross-provider failover and no lock-in.
- **Stateful memory**: persistent semantic long-term recall plus low-latency working memory, with multi-tenant isolation scopes and built-in PII redaction.
- **Open tool calling**: Model Context Protocol servers over several transports, fine-grained capability scoping, context capture and injection, and generative-UI artifacts.
- **Durable execution**: long-running, crash- and restart-safe agent workflows on Temporal with human-in-the-loop approval gates.
- **Full observability**: distributed tracing, token, latency and error telemetry, and one-line function instrumentation.
- **Model-agnostic**: target frontier or open-weight models through one model string; swap providers without touching agent code.
- **Multi-agent handoffs**: context-preserving delegation with history summarization, cycle detection and depth control.
- **Real-time streaming**: token, tool, handoff and memory events streamed as they happen.
- **Built-in evaluation**: turn production traces into golden datasets and regression-test agent quality.

## Wire compatibility with Python

The TypeScript and Python SDKs are interchangeable on the wire. Redis session keys and JSON, decision-trace
JSON, run-state format, streamed event types and payloads, tool schemas, error codes and messages, and
environment variable names and defaults are identical, so Python and JavaScript processes can share
sessions, traces and one `.env`. A shared conformance suite (`conformance/`) runs against both SDKs in CI.

| TypeScript version | Wire-compatible with Python continuum |
|---|---|
| `2.1.0-alpha.N` | `2.1.0` |

## Runtimes

| Runtime | Support |
|---|---|
| Node.js 22.12+ | Full (CI on Node 22 and 24) |
| Bun 1.2+ | All packages except the Node-only ones: the Temporal runtime and `@shyftlabs/continuum-memory-mem0` |
| Deno 2.1+ | Through `npm:` specifiers; same as Bun |
| Edge (Workers, Vercel Edge) | `@shyftlabs/continuum-core`, the LLM layer over `fetch`, Upstash sessions, System One Jev backends, decision traces |

Every package ships ESM and CommonJS builds with type declarations. Per-package detail is in
[`docs/features.md`](docs/features.md).

## Quick start

**Requirements:** Node.js 22.12+ (or Bun / Deno) and Docker (for Redis, Qdrant/Milvus, Langfuse).

```bash
npm install shyftlabs-continuum
# pnpm add shyftlabs-continuum
# bun add shyftlabs-continuum
# deno add npm:shyftlabs-continuum

npx @shyftlabs/continuum-cli up                  # start local infra (Redis + Qdrant); writes ./.env
echo "OPENAI_API_KEY=sk-…" >> .env     # add your provider key(s), see Configuration below
```

`continuum up` ships with `@shyftlabs/continuum-cli`: it locates the bundled Docker stack (the same files as the
Python SDK) and starts it, so there is no compose file to find or copy. It defaults to the **minimal**
profile (Redis + Qdrant); pick a bigger one with `continuum up standard` / `continuum up full`.

> **Contributors** working from a clone: `git clone https://github.com/shyftlabs/continuum-ts.git && cd continuum-ts`,
> then `corepack enable && pnpm install`, `cp .env.template .env`, and see [`CONTRIBUTING.md`](CONTRIBUTING.md).

#### Infrastructure profiles

| Command | Services started | Use it when |
|---|---|---|
| `continuum up` *(minimal)* | Redis + Qdrant (2 containers) | Day-to-day development: a stateful agent with memory, nothing heavy. |
| `continuum up standard` | minimal + Langfuse stack (8) | You want tracing in the [Langfuse UI](http://localhost:3000). |
| `continuum up full` | everything (13), incl. Temporal + Milvus | Durable workflows (Temporal) or the Milvus vector store. |

Each profile also writes a managed block to `./.env` (`VECTOR_STORE_PROVIDER`, `LANGFUSE_ENABLED`, …)
so the SDK only talks to services that are running. Other commands: `continuum down [-v]`,
`continuum status`, `continuum logs [service] [-f]`, `continuum config-path`.

**Port conflicts?** Every published host port is overridable through `.env` (defaults shown):
`SESSION_REDIS_PORT=6380`, `QDRANT_PORT=6333`, `QDRANT_GRPC_PORT=6334`, `MILVUS_PORT=19530`,
`LANGFUSE_WEB_PORT=3000`, `LANGFUSE_WORKER_PORT=3030`, `LANGFUSE_POSTGRES_PORT=5433`,
`LANGFUSE_REDIS_PORT=6382`, `CLICKHOUSE_HTTP_PORT=8123`, `CLICKHOUSE_NATIVE_PORT=9000`,
`MINIO_API_PORT=9090`, `MINIO_CONSOLE_PORT=9091`, `TEMPORAL_PORT=7233`, `TEMPORAL_UI_PORT=8233`,
`TEMPORAL_POSTGRES_PORT=5434`. For the stores the SDK connects to (`QDRANT_PORT`, `MILVUS_PORT`,
`SESSION_REDIS_PORT`), the same variable drives both the container and the client.

Your first agent (an ES module, so top-level `await` works):

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum";

const agent = new BaseAgent({
  name: "hello-agent",
  instructions: "You are a friendly assistant.",
  model: "gpt-4o-mini",
});
const runner = new AgentRunner();
const response = await runner.run(agent, "Hi!");
console.log(response.content);
```

`runner.run()` returns an `AgentResponse` with `content`, `structuredOutput`, `usage`, `toolCalls`,
`runArtifacts`, `latencyMs` and the full `handoffChain`. See the [docs](docs/README.md) for streaming,
tools/MCP, memory, handoffs and workflows.

> `shyftlabs-continuum` is the whole SDK in one install, like `pip install shyftlabs-continuum`: importing
> it starts the runtime container and registers the OpenAI (default, `gemini/`, `google/`, Smart Gateway)
> and Anthropic providers, Redis sessions and mem0 memory. It brings the SDKs of Python's base install
> (`openai`, `@anthropic-ai/sdk`, `ioredis`, `mem0ai`, `@qdrant/js-client-rest`, `langfuse`,
> `@modelcontextprotocol/sdk`). Temporal (`shyftlabs-continuum/temporal` plus the `@temporalio/*` peers),
> Milvus, Upstash, deepeval and local Hugging Face models stay optional installs, as Python's extras.
> For a smaller install, use the scoped `@shyftlabs/continuum-*` packages and import each provider's
> `/register` entry (`@shyftlabs/continuum-llm-openai/register`, `@shyftlabs/continuum-llm-anthropic/register`).

## Configuring Continuum

Continuum is configured through environment variables, with the same names and defaults as the Python
SDK (copy [`.env.template`](.env.template) to `.env`). `.env` is read once from the working directory
and never overrides a variable that is already set. Set keys only for the providers and components you
use. The most common settings:

#### LLM providers and routing

| Variable | Description | Example |
|---|---|---|
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | Provider API keys: set the one(s) you use | `sk-…` |
| `DEFAULT_LLM_MODEL` | Default model (`provider/model`, or a bare name for OpenAI). If unset it is provider-aware: derived from whichever API key is present, so chat and framework meta-operations (routing, reflection, summarization) need no OpenAI key on an Anthropic- or Gemini-only setup. (Memory embeddings still default to the OpenAI embedder; see `EMBEDDER_PROVIDER`.) | `gemini/gemini-2.5-flash` |
| `ANTHROPIC_DEFAULT_MODEL` | Default model when only an Anthropic key is set (and `DEFAULT_LLM_MODEL` is unset) | `claude-haiku-4-5` |
| `GEMINI_DEFAULT_MODEL` | Default model when only a Gemini key is set (and `DEFAULT_LLM_MODEL` is unset) | `gemini/gemini-2.5-flash` |
| `FALLBACK_LLM_MODEL` | Model used if the default fails | `gpt-4o-mini` |
| `LLM_ENABLE_FALLBACK` | Automatically fall back on provider errors | `true` |
| `SMART_LAYER_ENABLED` | Enable cost-aware tier routing (Smart Inference) | `true` |

#### Memory (long-term) and embeddings

| Variable | Description | Example |
|---|---|---|
| `MEMORY_ENABLED` | Enable mem0-backed long-term memory | `true` |
| `VECTOR_STORE_PROVIDER` | Vector store backend | `qdrant` / `milvus` |
| `EMBEDDER_PROVIDER` / `EMBEDDER_MODEL` | Embedding provider and model | `openai` / `text-embedding-3-small` |
| `MEMORY_ISOLATION` | Scope of memory isolation | `user` / `agent` / `run` / `shared` |
| `MEMORY_MAX_QUERY_CHARS` | Truncate long search queries before the embedder (avoids the ~8191-token cap; empty disables) | `8000` |

#### Sessions (short-term)

| Variable | Description | Example |
|---|---|---|
| `SESSION_ENABLED` | Enable Redis-backed conversation sessions | `true` |
| `SESSION_REDIS_HOST` / `SESSION_REDIS_PORT` | Redis connection | `localhost` / `6380` |
| `SESSION_TTL_SECONDS` | Session lifetime | `172800` |

#### Observability (Langfuse)

| Variable | Description | Example |
|---|---|---|
| `LANGFUSE_ENABLED` | Enable tracing | `true` |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | Langfuse credentials | `pk-…` / `sk-…` |
| `LANGFUSE_HOST` | Langfuse endpoint | `http://localhost:3000` |

#### Temporal (optional, durable workflows)

| Variable | Description | Example |
|---|---|---|
| `TEMPORAL_ENABLED` | Enable durable workflow orchestration | `false` |
| `TEMPORAL_HOST` | Temporal frontend | `localhost:7233` |

> Optional packages instead of Python extras: `@shyftlabs/continuum-temporal` + `@temporalio/*` for Temporal,
> `@shyftlabs/continuum-evaluation` + `deepeval` for evaluation, `@shyftlabs/continuum-memory-mem0` + `mem0ai` for long-term
> memory, and `@huggingface/transformers` for the `local:` System One backend. Headroom compression uses
> the sidecar (`HEADROOM_MODE=endpoint`); its in-process mode is Python-only. The Laya System One backend
> is not part of the TypeScript port. See [`installation.md`](docs/installation.md) and
> [`.env.template`](.env.template) for the complete, annotated reference.

## Components

| Component | Package | What it does |
|---|---|---|
| **Everything** | `shyftlabs-continuum` | The whole public API in one import (Python `continuum`) |
| **Agents** | `@shyftlabs/continuum-agent` | `BaseAgent` + `AgentRunner`: config, hooks, structured outputs, ReAct, handoffs |
| **Workflows** | `@shyftlabs/continuum-agent` | Nine multi-agent patterns plus DAG for chaining, branching, looping and self-improvement |
| **Smart Inference** | `@shyftlabs/continuum-agent/smart-layer`, `@shyftlabs/continuum-llm-openai` | Request classifier + cost-aware model routing with fallback, Smart Gateway |
| **LLM** | `@shyftlabs/continuum-llm`, `@shyftlabs/continuum-llm-openai`, `@shyftlabs/continuum-llm-anthropic` | `LLMClient`, provider routing by prefix, structured outputs, context management |
| **Memory** | `@shyftlabs/continuum-memory`, `@shyftlabs/continuum-memory-mem0` | mem0 + Qdrant/Milvus long-term memory, multi-tenant scopes |
| **Sessions** | `@shyftlabs/continuum-session`, `@shyftlabs/continuum-session-redis` | Redis (or Upstash) conversation history, session ownership |
| **Tools / MCP** | `@shyftlabs/continuum-tools` | MCP servers over Stdio/SSE/StreamableHTTP, function tools, tool approval, artifacts |
| **Temporal** | `@shyftlabs/continuum-temporal` | Durable, restart-safe workflows with human-in-the-loop gates |
| **Observability** | `@shyftlabs/continuum-observability`, `@shyftlabs/continuum-trace` | Langfuse traces, metrics, `observe()` wrappers, decision traces |
| **System One** | `@shyftlabs/continuum-system-one` | Typed-decision classifiers (Jev, OpenRouter, local NLI) |
| **Evaluation** | `@shyftlabs/continuum-evaluation` | Golden datasets + DeepEval metrics |
| **Runtime** | `@shyftlabs/continuum-runtime`, `@shyftlabs/continuum-connectors` | DI container, lifecycle, health checks, service connectors |
| **Primitives** | `@shyftlabs/continuum-core`, `@shyftlabs/continuum-headroom` | Settings, logging, errors, async context, Python-compatible helpers; Headroom compression |
| **CLI** | `@shyftlabs/continuum-cli` | `continuum up/down/status/logs`, MCP catalogue review |

## Documentation

Markdown docs live in [`docs/`](docs/README.md), with the same file names and section numbers as the
Python docs so cross-links such as `docs/tools.md §6.5` work in both repos. Start with
[`installation.md`](docs/installation.md), then [`GUIDE.md`](docs/GUIDE.md) and
[`features.md`](docs/features.md). The API reference is generated with `pnpm docs:api`.

## Examples

Runnable demos live under `playground/` (ported from the Python repo with the same routes and JSON):

- **`gateway-local-shop`**: an MCP server + agent + chat UI for a pet-shop assistant (server → agent → UI).
- **`gateway-multi-agent-shop`**: the multi-agent variant with routing and handoffs.
- **`frontend/commerce-chat`**: the demo web UI.

The full list is in [`docs/README.md`](docs/README.md#runnable-example-apps).

## Contributing

Contributions are welcome. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) for the branch model,
Conventional Commits, DCO sign-off, changesets and local setup (including the Docker dev environment). By
participating you agree to our [Code of Conduct](CODE_OF_CONDUCT.md).

- **Bugs and features**: use the [issue templates](.github/ISSUE_TEMPLATE)
- **Questions and ideas**: [GitHub Discussions](https://github.com/shyftlabs/continuum-ts/discussions)
- **Security**: report privately via [`SECURITY.md`](SECURITY.md), never a public issue

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright © 2025–2026
[ShyftLabs Inc.](https://shyftlabs.io/) See [`NOTICE`](NOTICE).

For commercial / enterprise inquiries (SLAs, indemnification, hosted offerings, custom features), contact
**[continuum@shyftlabs.io](mailto:continuum@shyftlabs.io)**.

<div align="center">
<br />
<sub>Built by <a href="https://shyftlabs.io/">ShyftLabs</a> · <a href="mailto:continuum@shyftlabs.io">continuum@shyftlabs.io</a></sub>
</div>
