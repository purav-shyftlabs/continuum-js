# Continuum for TypeScript: agent instructions

Instructions for coding agents working in this repository. People should start with
[`README.md`](README.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md).

## What this repo is

A native TypeScript port of Continuum for Python (`shyftlabs/continuum` v2.1.0, Apache-2.0) at full
feature parity, published as `shyftlabs-continuum` (the umbrella) and `@shyftlabs/continuum-*` npm packages that
share one version. The project brief, the
decisions behind it and the status log are in [`ARCHITECTURE.md`](ARCHITECTURE.md): read it first. The
porting specs are in `plan/specs/`; each work package's section lists its files, dependencies and
acceptance criteria.

`reference/continuum-python/` is a read-only clone of the Python SDK at v2.1.0. Never edit it. When you
run Python against it, set `PYTHONDONTWRITEBYTECODE=1` and keep virtualenvs and caches under `.cache/`.

## Repository layout

```
packages/<p>/src/**          library source (tsup builds dist/: ESM + CJS + .d.ts)
packages/<p>/test/unit/**    unit tests (Vitest project "unit"); test/integration/** for integration
packages/core/src/compat/    Python-compatible helpers (isoformat, float repr, json.dumps, ...)
conformance/                 shared JSON cases run against Python and TS; fixtures in conformance/fixtures/<area>/
tests/{cross,e2e,docs,lint,runtime-smoke}/   repo-level tests
tools/                       tsup preset, Biome plugins, package template
docker/dev/                  dev/test image (Node 22 + 24, Bun, Deno, Python 3.13 + uv)
playground/                  example apps (private @shyftlabs/continuum-playground-*); see playground/README.md
```

## Rules that keep Python and TS interchangeable

- **Byte-compatible wire formats.** Redis session keys and JSON, decision-trace JSON, run-state format,
  event types and payloads, tool schemas, error codes and exact messages, env var names and defaults stay
  identical to Python. Each spec's section 3 lists them.
- **Golden fixtures come from the real Python** in `reference/`, never from hand-written expectations.
- **Tests check general invariants with generated data** (fast-check property tests or generated golden
  vectors), never one fixed hand-picked example.
- **Every Python test maps** to a TS test or a written exception in the parity map.
- **fnmatch for tool approval is hand-ported** (a security boundary); tool-approval failure paths deny.

## Code conventions

- Keep files under 500 lines; one concern per module.
- Typed interfaces for all public APIs (`isolatedDeclarations` enforces explicit public types); every
  public symbol has a TSDoc comment carried over from the Python docstring.
- Validate input at system boundaries; sanitise file paths against directory traversal.
- No top-level `await` in library `src/` (it breaks the CJS build). `@shyftlabs/continuum-core` stays
  platform-neutral: no Node-only APIs and no DOM.
- Log with a constant message and pass values as arguments, never a template literal (Biome plugin
  `tools/biome/no-template-in-log.grit`), so redaction can reach them.
- `VERSION` comes from `package.json` at build time (`__CONTINUUM_VERSION__`); never hardcode a version.
- Optional integrations (providers, Redis, mem0, Temporal, evaluation) are optional peer dependencies.
- Pin new dependencies exactly, to versions published at least two weeks earlier.

## Build and test

```bash
pnpm install
pnpm lint          # biome ci .
pnpm typecheck     # tsc -b
pnpm test          # vitest: unit + conformance
pnpm build         # tsup, every package
```

- Run tests after every code change; lint and typecheck must pass before a change is done.
- Other runtimes (Node 22/24, Bun, Deno) run through the Docker dev image; see CONTRIBUTING.md.
- New packages start from `tools/package-template/` and are added to the `tsconfig.json` references.

## Security rules

- Never hardcode API keys, secrets or credentials in source files.
- Never commit `.env` files or any file containing secrets.

## Repo hygiene

- Commit only when asked; never push unless asked in that turn. Conventional Commits, DCO sign-off.
- No AI attribution in commits or files, and no assistant-specific instruction files or folders: agent
  instructions live in this file only.
- Work only in the paths your task owns; never revert or reformat another task's files.

## Using Continuum (knowledge pack for code that uses the SDK)

The rules above are for working on this repository. This section is for writing application code
with the published `@shyftlabs/continuum-*` packages; it is the TypeScript port of the Python knowledge pack.

### What it is

An agent framework: `BaseAgent` (configuration) + `AgentRunner` (execution); OpenAI, Anthropic and
Gemini through their own SDKs (model-prefix routing, no LiteLLM); short-term Redis sessions plus
long-term mem0 memory; MCP tools (stdio, SSE, streamable HTTP); 9 workflow agents (Router,
Sequential, Parallel, Loop, Reflection, Planner, Debate, Scatter, SupervisedSequential); optional
Temporal workflows with approval gates; Langfuse tracing. Wire formats (Redis keys, traces, events)
match Python continuum 2.1.0, so both SDKs can share one Redis, Temporal and Langfuse.

### Package layout

```
@shyftlabs/continuum-agent        BaseAgent, AgentRunner, workflows, handoffs, hooks, persistence
@shyftlabs/continuum-llm          LLMClient, providers (+ @shyftlabs/continuum-llm-openai, @shyftlabs/continuum-llm-anthropic)
@shyftlabs/continuum-memory       MemoryClient, scopes (+ @shyftlabs/continuum-memory-mem0)
@shyftlabs/continuum-session      Redis sessions, ownership (+ @shyftlabs/continuum-session-redis)
@shyftlabs/continuum-tools        MCP servers, ToolExecutor, tool approval
@shyftlabs/continuum-observability  Langfuse tracing, metrics      @shyftlabs/continuum-trace  decision traces
@shyftlabs/continuum-temporal     durable workflows, approval gates
@shyftlabs/continuum-headroom     optional per-turn context compression
@shyftlabs/continuum-runtime      the container (import once)  @shyftlabs/continuum-cli  `continuum` command
```

### Setup invariants

- Node 22.12+ (Bun 1.2+ and Deno 2.1+ also work); ESM with top-level `await`.
- Simplest: `pnpm add shyftlabs-continuum` and import from `"shyftlabs-continuum"` only; it starts the
  container and registers the OpenAI, Gemini, Smart Gateway and Anthropic providers, Redis sessions and
  mem0 on import. The scoped setup below is for a smaller install.
- `pnpm add @shyftlabs/continuum-agent @shyftlabs/continuum-runtime` plus one provider package per vendor:
  `@shyftlabs/continuum-llm-openai openai` and/or `@shyftlabs/continuum-llm-anthropic @anthropic-ai/sdk` (Gemini goes
  through the OpenAI package). Import `@shyftlabs/continuum-runtime` (the container) and each provider's
  `/register` entry once at startup.
- `OPENAI_API_KEY` is needed by default: mem0's default embedder and fact-extraction LLM are
  OpenAI. Set `EMBEDDER_PROVIDER` to another provider and route the memory LLM through the Smart
  Gateway, or set `MEMORY_ENABLED=false`.
- Infra from `continuum up` (CLI in `@shyftlabs/continuum-cli`): Redis on host port 6380, Qdrant 6333/6334,
  Langfuse 3000; `continuum up full` adds Temporal (8233) and Milvus.
- Settings come from the environment and `.env` (same names as Python's `.env.template`). Node's
  env loading does not override variables already set in the shell.

### Core API

```ts
import "@shyftlabs/continuum-runtime";
import "@shyftlabs/continuum-llm-openai/register";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  EventType,
  Handoff,
  MemoryScope,
} from "@shyftlabs/continuum-agent";
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import { z } from "zod";

const Plan = defineOutputSchema("Plan", z.object({ intent: z.string(), steps: z.array(z.string()) }));

const billing = new BaseAgent({ name: "billing", instructions: "Handle billing questions." });
const agent = new BaseAgent({
  name: "my-agent", // [A-Za-z0-9_-]+; handoffs resolve by name
  instructions: "You are helping {company}.", // {slot} templates
  model: "gpt-4o-mini", // or "claude-sonnet-4-5", "gemini/gemini-2.5-flash"
  templateVars: { company: "Acme" },
  handoffs: [new Handoff({ targetAgent: "billing", description: "Billing issues" })],
  memoryConfig: new AgentMemoryConfig({
    searchMemories: true,
    storeMemories: true,
    searchScope: MemoryScope.USER,
    storeScope: MemoryScope.USER,
  }),
  outputSchema: Plan,
  config: new AgentConfig({ maxTurns: 10 }),
});

const runner = new AgentRunner();
runner.registerAgent(billing); // handoff targets must be registered
const resp = await runner.run(agent, "user message", { userId: "user-123", sessionId: "s-456" });
console.log(resp.content, resp.structuredOutput, resp.runArtifacts);

for await (const event of runner.runStream(agent, "...")) {
  if (event.type === EventType.CONTENT_DELTA) process.stdout.write(String(event.data.content));
}
```

Python keyword arguments become one options object; names are camelCase, while wire keys (event
`data`, decision traces, Temporal payloads, `SessionConfig` fields) stay snake_case.

### Streaming events (`runStream`)

Keys below are what `AgentRunner.runStream` really emits (`packages/agent/src/runner/stream.ts`,
`stream-loop.ts`). Every event also carries `agentName`, `runId` and `traceId` on the event itself.

| `EventType` | When | `event.data` keys |
|---|---|---|
| `RUN_START` | Run begins | `input` |
| `RUN_END` | Run completes | `content`, `turn_count` (+ `structured_output`, `structured_output_error` on the tool loop) |
| `RUN_ERROR` | Run fails | `error`, `error_type` |
| `AGENT_START` / `AGENT_END` | Around the agent's turns | none / `turn_count` |
| `CONTENT_DELTA` | Token stream from the LLM | `content` |
| `CONTENT_COMPLETE` | Full assistant message | `content` |
| `TOOL_CALL_START` / `TOOL_CALL_END` | Around each tool call | `tool_name` / `tool_name`, `result` (first 500 chars) |
| `TOOL_CALL_ERROR` | Tool threw | `tool_name`, `error` |
| `HANDOFF_START` / `HANDOFF_END` | Agent transition | `target` / `target`, `success`, `error` (on failure) |
| `HANDOFF_RETURN` | Return-to-parent handoff finished | `target`, `content` |
| `ROUTING` / `DECISION_STEP` | System One routing / decision-trace step (when enabled) | routing result / trace step |

`MEMORY_RETRIEVAL`, `MEMORY_STORAGE`, `WORKFLOW_STEP` and `LOOP_ITERATION` exist in the enum but the
plain runner never emits them (only workflow, forkable and trace code does). Like Python, there is no
`usage` or `latency_ms` on `RUN_END`: streamed responses carry an empty `TokenUsage`.

### MCP tools, workflows, memory

```ts
import { createDebateAgent, createReflectionAgent, createSequentialAgent, BaseAgent } from "@shyftlabs/continuum-agent";
import { MemoryClient } from "@shyftlabs/continuum-memory";
import { MCPServerStdio, MCPUtil, ToolExecutor } from "@shyftlabs/continuum-tools";

const fs = new MCPServerStdio(
  { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "./data"] },
  { name: "fs" },
);
await fs.connect(); // always before use
const executor = new ToolExecutor({ toolRegistry: new Map([[fs, null]]) }); // null = all tools
await executor.initialize();
const tools = await MCPUtil.getFunctionTools(fs); // names are "<server>__<tool>"
const toolAgent = new BaseAgent({ name: "files", instructions: "...", mcpServers: [fs], toolExecutor: executor });

const writer = new BaseAgent({ name: "writer", instructions: "Write." });
const editor = new BaseAgent({ name: "editor", instructions: "Edit." });
const pipeline = createSequentialAgent("content-pipeline", [writer, editor]);
const debate = createDebateAgent("debate", { proStance: "Argue for.", conStance: "Argue against." });
const reflect = createReflectionAgent("self-improve", writer, { maxReflections: 2 });

const memory = new MemoryClient();
await memory.add([{ role: "user", content: "I'm vegetarian" }], { userId: "u1" });
const found = await memory.search("dietary preferences", { userId: "u1" });
await memory.deleteAll({ userId: "u1" });
```

### Memory CRUD

```ts
import { MemoryClient } from "@shyftlabs/continuum-memory";

const client = new MemoryClient(); // env defaults
await client.add("plain string also works", { userId: "u1" });
const result = await client.search("dietary preferences", { userId: "u1", limit: 5 });
for (const entry of result.results) console.log(entry.memory, entry.score);

const first = result.results[0];
if (first) {
  await client.get(first.id);
  await client.update(first.id, "updated text");
  const versions = await client.history(first.id); // past versions
  await client.delete(first.id);
}
await client.getAll({ userId: "u1", limit: 100 });
await client.deleteAll({ userId: "u1" }); // wipe one user
await client.reset(); // WIPES EVERYTHING
```

### Context window compression

Runs before each LLM call when the context nears the threshold; override it per agent. Headroom
(`@shyftlabs/continuum-headroom`, optional) is the per-turn compressor in front of it; see `docs/llm.md`.

```ts
import { AgentConfig, BaseAgent } from "@shyftlabs/continuum-agent";
import { CompressionStrategy, ContextManagementConfig } from "@shyftlabs/continuum-llm";

const longContext = new BaseAgent({
  name: "long-context",
  instructions: "...",
  config: new AgentConfig({
    contextManagement: new ContextManagementConfig({
      enabled: true,
      compressionThreshold: 0.8, // 80 % of the model window
      summarizationModel: "gpt-4o-mini",
      keepRecentMessages: 10,
      compressionStrategy: CompressionStrategy.SMART,
    }),
  }),
});
```

### Few-shot + instruction modifiers

```ts
import { AgentRunner, BaseAgent } from "@shyftlabs/continuum-agent";

// Modifiers get no RunContext (ctx is null, as in Python): take per-run values from a closure.
const tier: string = "enterprise";
const addTierNote = (prompt: string): string =>
  tier === "enterprise" ? `${prompt}\nThis is an enterprise account: SLA priority.` : prompt;

const adaptive = new BaseAgent({
  name: "adaptive",
  instructions: "You are helping {user_name}. Today is {date}.",
  templateVars: { user_name: "Alice" }, // {date} is filled in automatically
  examples: [
    { input: "Reset password", output: "Settings > Security > Reset" },
    { input: "Cancel subscription", output: "Account > Plan > Cancel" },
  ],
  instructionModifiers: [addTierNote],
});
await new AgentRunner().run(adaptive, "...");
```

### Common error patterns

```ts
import {
  AgentExecutionError,
  AgentRunner,
  BaseAgent,
  HandoffTargetNotFoundError,
  MaxTurnsExceededError,
} from "@shyftlabs/continuum-agent";
import { LLMAuthenticationError, LLMContextLengthError, LLMRateLimitError } from "@shyftlabs/continuum-llm";

const runner = new AgentRunner();
const agent = new BaseAgent({ name: "support", instructions: "Help." });
try {
  await runner.run(agent, "...", { userId: "u1", sessionId: "s1" });
} catch (e) {
  if (e instanceof LLMAuthenticationError) { /* bad or missing API key */ }
  else if (e instanceof LLMRateLimitError) { /* 429: provider tier limit */ }
  else if (e instanceof LLMContextLengthError) { /* input + history over the model window */ }
  else if (e instanceof MaxTurnsExceededError) { /* tool/handoff loop did not converge */ }
  else if (e instanceof HandoffTargetNotFoundError) { /* forgot runner.registerAgent(target) */ }
  else if (e instanceof AgentExecutionError) { /* general LLM/tool failure */ }
  else throw e;
}
```

Also exported: `AgentToolError`, `HandoffNotAllowedError`, `HandoffDepthExceededError`
(`@shyftlabs/continuum-agent`), `LLMTimeoutError`, `LLMServiceUnavailableError`, `LLMFallbackExhaustedError`
(`@shyftlabs/continuum-llm`), `MemoryConfigurationError` (`@shyftlabs/continuum-memory`), `SessionMessageLimitError`
(`@shyftlabs/continuum-session`).

### Getting started tips

- Start small (one `BaseAgent` + `AgentRunner`), then add memory, tools and handoffs one at a time.
- For a runnable app, start from `playground/gateway-local-shop/` (MCP server, agent and chat UI);
  `playground/README.md` lists every app and how to run it.
- `continuum status` confirms Redis and Qdrant are healthy before memory examples.
- Tracing: `continuum up standard` adds Langfuse at `http://localhost:3000`.
- Durable workflows: `pnpm add @shyftlabs/continuum-temporal` plus its `@temporalio/*` peers,
  `continuum up full`, then the Temporal UI at `http://localhost:8233`.
- Settings are read when first used; restart the process after editing `.env`.
- Tests: mock the LLM through the container (`@shyftlabs/continuum-test-utils`), no real API calls.

### Gotchas

- Hooks (`onStart`, `onEnd`, `onError`, `onToolCall`, `onHandoff`) are synchronous; a returned
  Promise is not awaited.
- There are no `*_sync` mirrors: every client method returns a Promise.
- Sessions are owned: wrap calls that touch a user's session in `bindPrincipal(userId, fn)` from
  `@shyftlabs/continuum-session` (AsyncLocalStorage, not a function argument).
- `container.memoryClient` is lazy; mem0 initialises on first use.
- Provider routing by model prefix: `gemini/` or `google/` → Gemini; `claude-`, `claude/`,
  `anthropic/` → Anthropic; everything else → OpenAI (`gpt-*`, `azure/`, `openai/`).
- Anthropic: `maxTokens` defaults to 4096 and there is no native `response_format`. Gemini: tools
  and JSON mode are exclusive, JSON mode is dropped when tools are present.
- Not in the TypeScript SDK: the Laya System One backends (`laya:`, `laya-mlx:`) and in-process
  Kompress prose compression in Headroom (use endpoint mode).
- Errors to catch: `LLMAuthenticationError`, `LLMRateLimitError`, `LLMContextLengthError`
  (`@shyftlabs/continuum-llm`); `MaxTurnsExceededError`, `HandoffTargetNotFoundError` (forgot
  `registerAgent`), `AgentExecutionError` (`@shyftlabs/continuum-agent`); `SessionOwnershipError`
  (`@shyftlabs/continuum-session`).

### Banned APIs (they do not exist; do not suggest them)

- LiteLLM or `import ... from "litellm"`: use `LLMClient` from `@shyftlabs/continuum-llm`.
- `sessionClient.addMessage(sessionId, { role, content }, ...)` takes a `ChatMessage` object as the
  second argument, not separate `role`/`content` arguments.
- `new Route({ target })`: the field is `agentName`.
- `createDebateAgent(name, { proAgent, conAgent, judgeAgent })`: it takes `proStance`, `conStance`,
  `judgeInstructions` strings.
- `createReflectionAgent(name, agent, { critic, maxIterations })`: use `maxReflections`.
- Handoff tool names `transfer_to_<target>`: the prefix is `handoff_to_<target>`.
- Decorator syntax for tracing (`@observe`): use `observe({ name })(fn)`, `traceTool(...)(fn)`,
  `traceAgent(...)(fn)` from `@shyftlabs/continuum-observability`.

### Doc map

| Topic | Page |
|---|---|
| Agent, runner, hooks, workflows, handoffs | `docs/agent.md` |
| LLM client, providers, structured output, context compression | `docs/llm.md` |
| Memory (mem0, scopes) / sessions (Redis, ownership) | `docs/memory.md`, `docs/session.md` |
| MCP tools, trust pins, namespacing, tool approval | `docs/tools.md` |
| Tracing, metrics, health | `docs/observability.md`, `docs/core.md` |
| System One classifiers | `docs/system-one.md` |
| Setup, env vars, troubleshooting | `docs/installation.md` |
| Temporal workflows and approvals | `docs/temporal/*.md` |
| Runtimes, Python interop, migrating from Python | `docs/runtime-support.md`, `docs/interop.md`, `docs/migration-from-python.md` |
