<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/shyftlabs/continuum/main/docs/assets/continuum-logo-dark.png" />
  <img src="https://raw.githubusercontent.com/shyftlabs/continuum/main/docs/assets/continuum-logo.png" alt="Continuum" width="460" />
</picture>

##### by **[ShyftLabs](https://shyftlabs.io/)**

### The agent runtime for builders who ship, for JavaScript and TypeScript.

Build, run, and deploy reliable AI agents at enterprise scale: multi-LLM routing, persistent memory, MCP-native tools, durable workflows, and full observability, out of the box.

<br />

[![Node 22+](https://img.shields.io/badge/node-22.12+-0a0a0a.svg?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-Apache_2.0-0a0a0a.svg?style=for-the-badge)](LICENSE)
[![npm version](https://img.shields.io/npm/v/shyftlabs-continuum-ts?style=for-the-badge&color=0a0a0a&label=npm)](https://www.npmjs.com/package/shyftlabs-continuum-ts)

[![CI](https://img.shields.io/github/actions/workflow/status/purav-shyftlabs/continuum-js/ci.yml?branch=main&label=CI&logo=github)](https://github.com/purav-shyftlabs/continuum-js/actions/workflows/ci.yml)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Code of Conduct](https://img.shields.io/badge/code%20of%20conduct-v2.1-ff69b4.svg)](CODE_OF_CONDUCT.md)

[**Documentation**](docs/README.md) · [**Quick start**](#quick-start) · [**Configuration**](#configuring-continuum) · [**Components**](#components) · [**Examples**](#examples) · [**Contributing**](CONTRIBUTING.md)

</div>

---

**Continuum** is an agent framework for JavaScript and TypeScript. It unifies a typed agent core with cost-aware multi-model inference, stateful long- and short-term memory, standards-based tool calling, durable execution, and end-to-end observability, all behind one small, composable, type-safe API.

> **Status: pre-release.** APIs can still change between alpha releases ([versioning](docs/versioning.md)).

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

## Performance

A streaming agent with one tool, 1,024 requests at once against a stand-in AI server (Node 24, average
of 10 runs):

| | |
|---|---|
| Answers per second | **1,102** |
| Time to first token | **630 ms** |
| CPU per answer | **1.2 ms** |
| Peak memory | **786 MB** |

Over 10,000 answers in a row the heap stays flat (19.2 MB → 19.4 MB). Provider SDKs load on first use,
so `import "shyftlabs-continuum-ts"` takes about 60 ms. Full results:
[continuum-js.vercel.app](https://continuum-js.vercel.app).

## Runtimes

| Runtime | Support |
|---|---|
| Node.js 22.12+ | Full (CI on Node 22 and 24) |
| Bun 1.2+ | All packages except the Node-only ones: the Temporal runtime and `shyftlabs-continuum-ts/memory-mem0` |
| Deno 2.1+ | Through `npm:` specifiers; same as Bun |
| Edge (Workers, Vercel Edge) | `shyftlabs-continuum-ts/core`, the LLM layer over `fetch`, Upstash sessions, System One Jev backends, decision traces |

Every package ships ESM and CommonJS builds with type declarations. Per-package detail is in
[`docs/features.md`](docs/features.md).

## Quick start

**Requirements:** Node.js 22.12+ (or Bun / Deno) and Docker (for Redis, Qdrant/Milvus, Langfuse).

```bash
npm install shyftlabs-continuum-ts
# pnpm add shyftlabs-continuum-ts
# bun add shyftlabs-continuum-ts
# deno add npm:shyftlabs-continuum-ts

npx continuum up                  # start local infra (Redis + Qdrant); writes ./.env
echo "OPENAI_API_KEY=sk-…" >> .env     # add your provider key(s), see Configuration below
```

`continuum up` comes with the package: it locates the bundled Docker stack and starts it, so there is no compose file to find or copy. It defaults to the **minimal**
profile (Redis + Qdrant); pick a bigger one with `continuum up standard` / `continuum up full`.

> **Contributors** working from a clone: `git clone https://github.com/purav-shyftlabs/continuum-js.git && cd continuum-js`,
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
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";

const agent = new BaseAgent({
  name: "hello-agent",
  instructions: "You are a friendly assistant.",
  model: "gpt-4o-mini",
});
const runner = new AgentRunner();
// Memory is per user, so pass who is talking; add sessionId to keep the conversation in Redis.
const response = await runner.run(agent, "Hi!", { userId: "user-1" });
console.log(response.content);
```

> **No Docker yet?** Set `MEMORY_ENABLED=false` in `.env` and the agent runs with only a provider key;
> start the infrastructure later for memory, sessions and tracing.

`runner.run()` returns an `AgentResponse` with `content`, `structuredOutput`, `usage`, `toolCalls`,
`runArtifacts`, `latencyMs` and the full `handoffChain`.

Stream the answer as it is generated:

```ts
import { AgentRunner, BaseAgent, EventType } from "shyftlabs-continuum-ts";

const agent = new BaseAgent({ name: "joker", instructions: "Tell short jokes.", model: "gpt-4o-mini" });
const runner = new AgentRunner();
for await (const event of runner.runStream(agent, "Tell me a joke", { userId: "user-1" })) {
  if (event.type === EventType.CONTENT_DELTA) process.stdout.write(String(event.data.content));
}
```

Give it a tool:

```ts
import {
  AgentRunner,
  BaseAgent,
  functionTool,
  MCPServerFunction,
  ToolExecutor,
} from "shyftlabs-continuum-ts";
import { z } from "zod"; // npm install zod@3

const getWeather = functionTool(async ({ city }) => `It is sunny in ${city}.`, {
  name: "get_weather",
  description: "Current weather for a city",
  schema: z.object({ city: z.string() }),
});
const executor = new ToolExecutor({
  toolRegistry: new Map([[new MCPServerFunction("local", [getWeather]), null]]),
});
await executor.initialize();

const weatherAgent = new BaseAgent({
  name: "weather",
  instructions: "Answer weather questions with the tool.",
  model: "gpt-4o-mini",
  tools: executor.getToolDefinitions(),
  toolExecutor: executor,
});
const reply = await new AgentRunner().run(weatherAgent, "Weather in Paris?", { userId: "user-1" });
console.log(reply.content);
```

MCP servers (stdio, SSE, streamable HTTP) plug into the same `ToolExecutor`. See the
[docs](docs/README.md) for memory, handoffs and workflows.

> `shyftlabs-continuum-ts` is the whole SDK in one install: importing it starts the runtime container and
> registers the OpenAI (default, `gemini/`, `google/`, Smart Gateway) and Anthropic providers, Redis
> sessions and mem0 memory. It brings `openai`, `@anthropic-ai/sdk`, `ioredis`, `mem0ai`,
> `@qdrant/js-client-rest`, `langfuse` and `@modelcontextprotocol/sdk`. Temporal
> (`shyftlabs-continuum-ts/temporal` plus the `@temporalio/*` peers), Milvus, Upstash, deepeval and local
> Hugging Face models are optional installs.
> Each part is also importable on its own, e.g. `shyftlabs-continuum-ts/agent` or
> `shyftlabs-continuum-ts/tools`; those entries start nothing on import, so import
> `shyftlabs-continuum-ts/runtime` and the providers' `/register` entries
> (`shyftlabs-continuum-ts/llm-openai/register`, `shyftlabs-continuum-ts/llm-anthropic/register`) yourself.

## Configuring Continuum

Continuum is configured through environment variables (copy [`.env.template`](.env.template) to
`.env`). `.env` is read once from the working directory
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

> Optional packages: `shyftlabs-continuum-ts/temporal` + `@temporalio/*` for Temporal,
> `shyftlabs-continuum-ts/evaluation` + `deepeval` for evaluation, `shyftlabs-continuum-ts/memory-mem0` + `mem0ai` for long-term
> memory, and `@huggingface/transformers` for the `local:` System One backend. Headroom compression runs
> through its sidecar (`HEADROOM_MODE=endpoint`). See [`installation.md`](docs/installation.md) and
> [`.env.template`](.env.template) for the complete, annotated reference.

## Components

| Component | Package | What it does |
|---|---|---|
| **Everything** | `shyftlabs-continuum-ts` | The whole public API in one import |
| **Agents** | `shyftlabs-continuum-ts/agent` | `BaseAgent` + `AgentRunner`: config, hooks, structured outputs, ReAct, handoffs |
| **Workflows** | `shyftlabs-continuum-ts/agent` | Nine multi-agent patterns plus DAG for chaining, branching, looping and self-improvement |
| **Smart Inference** | `shyftlabs-continuum-ts/agent/smart-layer`, `shyftlabs-continuum-ts/llm-openai` | Request classifier + cost-aware model routing with fallback, Smart Gateway |
| **LLM** | `shyftlabs-continuum-ts/llm`, `shyftlabs-continuum-ts/llm-openai`, `shyftlabs-continuum-ts/llm-anthropic` | `LLMClient`, provider routing by prefix, structured outputs, context management |
| **Memory** | `shyftlabs-continuum-ts/memory`, `shyftlabs-continuum-ts/memory-mem0` | mem0 + Qdrant/Milvus long-term memory, multi-tenant scopes |
| **Sessions** | `shyftlabs-continuum-ts/session`, `shyftlabs-continuum-ts/session-redis` | Redis (or Upstash) conversation history, session ownership |
| **Tools / MCP** | `shyftlabs-continuum-ts/tools` | MCP servers over Stdio/SSE/StreamableHTTP, function tools, tool approval, artifacts |
| **Temporal** | `shyftlabs-continuum-ts/temporal` | Durable, restart-safe workflows with human-in-the-loop gates |
| **Observability** | `shyftlabs-continuum-ts/observability`, `shyftlabs-continuum-ts/trace` | Langfuse traces, metrics, `observe()` wrappers, decision traces |
| **System One** | `shyftlabs-continuum-ts/system-one` | Typed-decision classifiers (Jev, OpenRouter, local NLI) |
| **Evaluation** | `shyftlabs-continuum-ts/evaluation` | Golden datasets + DeepEval metrics |
| **Runtime** | `shyftlabs-continuum-ts/runtime`, `shyftlabs-continuum-ts/connectors` | DI container, lifecycle, health checks, service connectors |
| **Primitives** | `shyftlabs-continuum-ts/core`, `shyftlabs-continuum-ts/headroom` | Settings, logging, errors, async context; Headroom compression |
| **CLI** | `shyftlabs-continuum-ts/cli` | `continuum up/down/status/logs`, MCP catalogue review |

## Documentation

Markdown docs live in [`docs/`](docs/README.md). Start with
[`installation.md`](docs/installation.md), then [`GUIDE.md`](docs/GUIDE.md) and
[`features.md`](docs/features.md). The API reference is generated with `pnpm docs:api`.

## Examples

Runnable demos live under `playground/`:

- **`gateway-local-shop`**: an MCP server + agent + chat UI for a pet-shop assistant (server → agent → UI).
- **`gateway-multi-agent-shop`**: the multi-agent variant with routing and handoffs.
- **`frontend/commerce-chat`**: the demo web UI.

The full list is in [`docs/README.md`](docs/README.md#runnable-example-apps).

## Contributing

Contributions are welcome. Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) for the branch model,
Conventional Commits, DCO sign-off, changesets and local setup (including the Docker dev environment). By
participating you agree to our [Code of Conduct](CODE_OF_CONDUCT.md).

- **Bugs and features**: use the [issue templates](.github/ISSUE_TEMPLATE)
- **Questions and ideas**: [GitHub Discussions](https://github.com/purav-shyftlabs/continuum-js/discussions)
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
