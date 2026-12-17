# shyftlabs-continuum-ts

**The agent runtime for builders who ship, for JavaScript and TypeScript.** Build, run and deploy AI agents with
multi-LLM routing, persistent memory, MCP tools, durable workflows and observability, from one package.

By [ShyftLabs](https://shyftlabs.io/), Apache-2.0.

```bash
npm install shyftlabs-continuum-ts
# pnpm add shyftlabs-continuum-ts · yarn add shyftlabs-continuum-ts · bun add shyftlabs-continuum-ts
```

Node.js 22.12+, Bun 1.2+ or Deno 2.1+. ESM and CommonJS, with type declarations.

## Quick start

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";

const agent = new BaseAgent({
  name: "hello-agent",
  instructions: "You are a friendly assistant.",
  model: "gpt-4o-mini", // or "claude-sonnet-4-5", "gemini/gemini-2.5-flash"
});
const runner = new AgentRunner();
const response = await runner.run(agent, "Hi!", { userId: "user-1" });
console.log(response.content);
```

Set `OPENAI_API_KEY` (or `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`). Long-term memory, sessions and
tracing use local Redis, Qdrant and Langfuse: start them with `npx continuum up`, or set
`MEMORY_ENABLED=false` to run with only a provider key.

### Streaming

```ts
import { AgentRunner, BaseAgent, EventType } from "shyftlabs-continuum-ts";

const agent = new BaseAgent({ name: "joker", instructions: "Tell short jokes.", model: "gpt-4o-mini" });
const runner = new AgentRunner();
for await (const event of runner.runStream(agent, "Tell me a joke", { userId: "user-1" })) {
  if (event.type === EventType.CONTENT_DELTA) process.stdout.write(String(event.data.content));
}
```

### Tools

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
```

MCP servers (`MCPServerStdio`, `MCPServerSse`, `MCPServerStreamableHttp`) plug into the same executor.

## What's inside

- **Agents and workflows**: `BaseAgent` + `AgentRunner` with hooks, zod structured outputs, handoffs,
  and nine multi-agent patterns (sequential, parallel, loop, router, planner, reflection, debate,
  scatter, supervised).
- **Models**: OpenAI, Anthropic and Gemini through their own SDKs, routed by model name, with fallback
  and cost-aware Smart Inference.
- **Memory**: mem0 long-term memory on Qdrant or Milvus, Redis sessions, multi-tenant scopes, PII
  redaction.
- **Tools**: MCP over stdio, SSE and streamable HTTP, local function tools, tool approval.
- **Durable workflows**: Temporal with human-in-the-loop approval gates (`shyftlabs-continuum-ts/temporal`).
- **Observability and evaluation**: Langfuse tracing, metrics, decision traces, golden datasets.

Importing the package starts the runtime and registers every provider, Redis sessions and mem0, so no
other import is needed. Provider SDKs load on first use: the import takes about 60 ms.

## Performance

A streaming agent with one tool, 1,024 requests at once against a stand-in AI server (Node 24, average
of 10 runs): **1,102 answers per second**, **630 ms** to the first token, **786 MB** peak memory. Over
10,000 answers in a row the heap stays flat. Full results:
[continuum-js.vercel.app](https://continuum-js.vercel.app).

## Temporal (`shyftlabs-continuum-ts/temporal`)

The root entry imports no `@temporalio/*` package and exports the pure Temporal names
(`TemporalConfig`, `AgentRegistry`, `getAgentRegistry`, the workflow step and payload models). The
runtime names (`TemporalClient`, `WorkerManager`, `HumanInLoopManager`, `AgentWorkflow`,
`runAgentActivity`, `getTemporalClient`, `getWorkerManager`) live in `shyftlabs-continuum-ts/temporal`,
which needs the optional `@temporalio/*` peers.

## Subpath imports

Every part is also importable on its own: `shyftlabs-continuum-ts/agent`, `/llm`, `/llm-openai`,
`/llm-anthropic`, `/memory`, `/session`, `/tools`, `/temporal`, `/observability`, `/runtime` and more.
These entries start nothing on import, so import `shyftlabs-continuum-ts/runtime` and the providers'
`/register` entries yourself when you use them instead of the root. The package also installs the
`continuum` command (`npx continuum up` starts the local Redis, Qdrant and Langfuse).

## Links

[Documentation](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/README.md) ·
[Installation and configuration](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/installation.md) ·
[Examples](https://github.com/purav-shyftlabs/continuum-js/tree/main/playground) ·
[Issues](https://github.com/purav-shyftlabs/continuum-js/issues) ·
[Security](https://github.com/purav-shyftlabs/continuum-js/blob/main/SECURITY.md)

Licensed under the Apache License, Version 2.0. Copyright © 2025–2026 ShyftLabs Inc.
