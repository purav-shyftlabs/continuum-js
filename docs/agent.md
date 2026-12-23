# Agent Module

The agent module is the heart of Continuum. It defines the `BaseAgent`
abstraction, the `AgentRunner` execution engine, all nine workflow
patterns (Router/Sequential/Parallel/Loop/Reflection/Planner/Debate/
Scatter/SupervisedSequential), agent-to-agent **handoffs** with
history summarization, durable run state, and the lifecycle hooks that
let you observe or extend everything.

Package: `shyftlabs-continuum-ts/agent` (`pnpm add shyftlabs-continuum-ts`). The umbrella
`shyftlabs-continuum-ts` re-exports the common names (`BaseAgent`, `AgentRunner`,
the workflow factories, `Handoff`, `EventType`, ...). Names follow the
snake→camel rule of [`migration-from-python.md`](migration-from-python.md):
`max_turns` is `maxTurns`, `create_sequential_agent` is `createSequentialAgent`.
Wire values (event types, statuses, enum strings, JSON keys) stay snake_case and
identical to Python.

---

## 1 · Quick start

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts";

const agent = new BaseAgent({
  name: "hello-agent",
  instructions: "You are a friendly assistant.",
  model: "gpt-4o-mini",
});
const runner = new AgentRunner();
const response = await runner.run(agent, "Hi!");
console.log(response.content);
```

`AgentRunner.run()` returns an `AgentResponse` containing `content`,
`structuredOutput` (if you set `outputSchema`), `usage`, `toolCalls`,
`runArtifacts`, `latencyMs`, and the full handoff chain.

> **TS difference:** `asyncio.run(main())` becomes top-level `await` in an ES
> module. Constructors take one options object (`new BaseAgent({ name, ... })`)
> instead of keyword arguments.

---

## 2 · `BaseAgent`

`import { BaseAgent } from "shyftlabs-continuum-ts/agent";`

A class describing an agent (a `@dataclass` in Python). Every field has a
sensible default; only `name` is required.

| Field | Type | Default | Purpose |
|---|---|---|---|
| `name` | `string` | required | Unique id; matches `[A-Za-z0-9_-]+` |
| `instructions` | `string` | `""` | System prompt; supports `{slot}` template variables |
| `description` | `string` | `""` | Short blurb shown when this agent is referenced as a tool/route |
| `model` | `string` | `settings.defaultLlmModel` | LLM model. Provider routing is by prefix (see [`llm.md`](llm.md)) |
| `temperature` | `number \| null` | `0.7` | Sampling temperature; `null` omits it from the call |
| `maxTokens` | `number \| null` | `null` | Response cap |
| `tools` | `AgentTool[]` | `[]` | Pre-shaped tool definitions for the LLM (`ToolDefinition` or OpenAI-style objects) |
| `toolExecutor` | `ToolExecutor \| null` | `null` | Override the runner's executor for this agent |
| `mcpServers` | `MCPServer[]` | `[]` | MCP servers; tools are auto-discovered |
| `policyStore` | `PolicyStore \| null` | `null` | Access-control policies for tool/memory calls. `null` = no authorization (fail-open); wire `PolicyStore.defaultDeny([...])` to fail closed. See [Security](#security-posture) |
| `handoffs` | `Handoff[]` | `[]` | Allowed agent-to-agent transitions |
| `memoryConfig` | `AgentMemoryConfig` | `new AgentMemoryConfig()` | Memory search/store behavior |
| `config` | `AgentConfig` | `new AgentConfig()` | Run-level config (`maxTurns`, ReAct, scanners, ...) |
| `outputSchema` | `OutputSchema \| null` | `null` | zod schema (via `defineOutputSchema`) for validated structured output |
| `outputSchemaStrict` | `boolean` | `false` | Throw `StructuredOutputError` instead of a `null` `structuredOutput` |
| `enableJsonMode` | `boolean` | `false` | **Deprecated**: use `outputSchema`. Requests JSON without validating it |
| `jsonSchema` | `OutputSchema \| object \| null` | `null` | **Deprecated**: use `outputSchema` |
| `jsonStrict` | `boolean` | `true` | Strict JSON validation (applies to the deprecated `jsonSchema`) |
| `inputSchema` | `OutputSchema \| null` | `null` | Validate user input against this schema |
| `templateVars` | `Record<string, unknown>` | `{}` | Static slots resolved into `instructions` (e.g. `{company}`) |
| `examples` | `Record<string, unknown>[]` | `[]` | Few-shot pairs `[{ input: ..., output: ... }]` |
| `instructionModifiers` | `((prompt, context) => string)[]` | `[]` | Dynamic prompt rewrites at runtime |
| `onStart` | `(agent, ctx) => void` | `null` | Hook before run |
| `onEnd` | `(agent, ctx) => void` | `null` | Hook after run |
| `onError` | `(agent, error, ctx) => void` | `null` | Hook on error |
| `onToolCall` | `(agent, toolName, ctx) => void` | `null` | Hook before each tool call |
| `onHandoff` | `(agent, target, ctx) => void` | `null` | Hook when handing off |
| `metadata` | `Record<string, unknown>` | `{}` | Free-form metadata (forwarded to traces) |
| `tags` | `string[]` | `[]` | Tags forwarded to traces |

TS-only fields with no Python counterpart in this table: `extraBody` (provider
body params passed through verbatim) and `gatewayMode` (Smart Gateway mode
override); both exist in Python 2.1.0 too, the Python page just does not list them.

### Methods

| Method | Returns | Description |
|---|---|---|
| `systemPrompt` *(getter)* | `string` | Resolved prompt without runtime context |
| `resolveSystemPrompt(context = null)` | `string` | Resolves with template vars + few-shot + modifiers |
| `getToolsForLlm()` | `Record<string, unknown>[]` | All tools (incl. handoffs and `think`) shaped for the LLM |
| `getHandoff(targetName)` | `Handoff \| null` | Lookup handoff by target |
| `canHandoffTo(targetName)` | `boolean` | True if a matching handoff is configured |
| `isHandoffToolCall(toolName)` | `[boolean, string \| null]` | Detect if a tool call is actually a handoff |
| `clone(overrides = {})` | `BaseAgent` | Deep copy with overrides |
| `toDict()` | `Record<string, unknown>` | Serializable representation (snake_case keys, as Python) |
| `toToolDefinition(description = null)` | `Record<string, unknown>` | Wrap this agent so another agent can call it as a tool |

### `createAgent` factory

Sugar for the common case:

```ts
import { createAgent, MemoryScope } from "shyftlabs-continuum-ts/agent";

const agent = createAgent("support", "Help the customer.", {
  model: "gpt-4o-mini",
  tools: [],
  handoffs: [],
  memoryScope: MemoryScope.USER,
  storeMemories: true,
  searchMemories: true,
  outputSchema: null,
});
```

> **TS difference:** `name` and `instructions` are positional; everything else is
> an options object.

### `agentAsTool`

Wrap one agent as a callable tool for another agent (multi-agent
delegation without explicit handoffs):

```ts
import { agentAsTool, BaseAgent } from "shyftlabs-continuum-ts/agent";

declare const researcher: BaseAgent;

const researcherTool = agentAsTool(researcher, "Research a topic");
const writer = new BaseAgent({ name: "writer", tools: [researcherTool], instructions: "..." });
```

---

## 3 · `AgentRunner`

`import { AgentRunner } from "shyftlabs-continuum-ts/agent";`

```ts
import { AgentRunner } from "shyftlabs-continuum-ts/agent";

const runner = new AgentRunner({
  container: null, //       DI container; defaults to global
  llmClient: null, //       Override LLM client
  memoryClient: null, //    Override memory
  sessionClient: null, //   Override session
  toolExecutor: null, //    Override tool executor
  tracingManager: null, //  Override tracing
  stateManager: null, //    Override RunStateManager (durable runs)
  config: null, //          new RunnerConfig(): see below
  agentRegistry: null, //   { name: BaseAgent } for handoff resolution
});
```

### `run()` (non-streaming)

```ts
import { type AgentResponse, AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";

declare const runner: AgentRunner;
declare const agent: BaseAgent;
declare const input: string; // string | message objects

const response: AgentResponse = await runner.run(agent, input, {
  sessionId: null, //      Redis history key
  conversationId: null, // Conversation scope
  userId: null, //         Memory scoping
  context: null, //        Pre-built RunContext
  maxTurns: null, //       Override agent.config.maxTurns
  traceId: null, //        Pre-existing trace
  metadata: null, //       Forwarded to traces
  tags: null, //           Forwarded to traces
  requireSession: null, // true: throw if sessionId names no session; null: SessionConfig default
});
```

### `runStream()`

```ts
import { AgentRunner, BaseAgent, EventType } from "shyftlabs-continuum-ts/agent";

declare const runner: AgentRunner;
declare const agent: BaseAgent;

for await (const event of runner.runStream(agent, "Tell me a story")) {
  if (event.type === EventType.CONTENT_DELTA) {
    process.stdout.write(String(event.data.content));
  } else if (event.type === EventType.TOOL_CALL_START) {
    // ...
  }
}
```

> Workflow agents (Sequential, Reflection, ...) have no token-level stream: their
> orchestration runs in `execute()` and returns a complete result. `runStream()`
> runs them to completion and emits the final result as a single
> `CONTENT_DELTA` + `CONTENT_COMPLETE`, still wrapped in the normal
> `RUN_START ... RUN_END` events, so streaming callers keep working.

> **TS difference:** `runStream()` returns an `AsyncGenerator`. Like a Python async
> generator it is lazy: nothing runs until the first pull. Breaking out of the
> `for await` loop stops the run without finalizing it. A run error arrives
> (thrown) after its `RUN_ERROR` and `RUN_END` events.

> To serve the stream to a browser, return `toResponse(runner.runStream(...))` from a route handler
> and read it with `readAgentStream` or the React `useAgent` hook: see
> [frontend-streaming.md](frontend-streaming.md).

### Runner methods

- `registerAgent(agent)`: required for handoff targets
- `getAgent(name): BaseAgent | null`
- `llmClient` / `memoryClient` / `sessionClient` / `stateManager` *(getters)*

### Execution flow (what `run()` does)

1. Validate input against `agent.inputSchema` (if any)
2. Build `RunContext` and `RunState`; start trace span
3. Load `tool_context_state` from session (carries MCP `session_id` etc.)
4. **`MessageBuilder.prepareMessages`** assembles:
   - System prompt → ReAct scaffold (if enabled)
   - Tool-context injection
   - Long-term memory facts (Qdrant search) as a system message
   - Session history (Redis)
   - Optional `ragContext`
   - Sanitize user input → run `inputScanners`
   - Append user message
   - Proactive context compression if near token limit
5. Optional silent **reasoning pass** if `agent.config.reasoningMode` is `true`
6. **`Executor.executeLoop`** repeats up to `maxTurns`:
   - Call LLM with tools
   - If tool calls → `ToolHandler` runs them, results fed back as messages
   - If a handoff tool was returned → `HandoffExecutor` summarizes history and recursively runs the target
7. **`RunFinalizer`** persists session, stores memories, cleans up
8. Return `AgentResponse`

A circuit breaker guards the loop (`circuitBreakerThreshold` /
`circuitBreakerCooldown` on `RunnerConfig`).

---

## 4 · Configuration dataclasses

All importable from `shyftlabs-continuum-ts/agent`. Each is a class constructed with one
options object (`new AgentConfig({ maxTurns: 10 })`); omitted fields take the
defaults below.

### `AgentMemoryConfig`

| Field | Type | Default | Notes |
|---|---|---|---|
| `searchMemories` | `boolean` | `true` | Retrieve long-term memories before LLM call |
| `searchScope` | `MemoryScope` | `USER` | Where to search |
| `searchLimit` | `number` | `5` | Top-K |
| `searchThreshold` | `number` | `0.0` | Min similarity |
| `storeMemories` | `boolean` | `true` | Run mem0 fact extraction after the turn |
| `storeScope` | `MemoryScope` | `USER` | Where to write |
| `storeAssistantMessages` | `boolean` | `true` | Store LLM outputs |
| `storeUserMessages` | `boolean` | `true` | Store user inputs |
| `extractionPrompt` | `string \| null` | `null` | Custom prompt for fact extraction |
| `preStoreFilter` | `((facts: string[]) => string[]) \| null` | `null` | PII filter applied to extracted facts |
| `onStored` | `((facts: string[]) => void) \| null` | `null` | Side-effect callback after store |
| `broadcastLearnings` | `boolean` | `false` | Share high-importance memories |
| `broadcastTo` | `string[] \| null` | `null` | Target agent names |
| `broadcastThreshold` | `number` | `0.8` | Importance threshold for broadcast |

### `AgentConfig`

| Field | Type | Default | Notes |
|---|---|---|---|
| `model` | `string` | `settings.defaultLlmModel` | |
| `temperature` | `number \| null` | `0.7` | |
| `maxTokens` | `number \| null` | `null` | |
| `maxTurns` | `number` | `25` | LLM/tool turn cap |
| `timeout` | `number` | `300` | Seconds per turn |
| `retryCount` | `number` | `3` | LLM call retries |
| `maxConsecutiveHandoffs` | `number` | `3` | How many times in a row this agent may send the **same** request (`reason` + `context`) to the **same** target before `HandoffLoopError`. Handing one target *different* requests (fan-out over N items) is never blocked at any N. Raise it only for a dispatcher that means to repeat one request; `maxTurns` stays the backstop |
| `memory` | `AgentMemoryConfig` | default | |
| `handoff` | `HandoffConfig` | default | |
| `contextManagement` | `ContextManagementConfig \| null` | `null` | Per-agent compression override |
| `inputSanitization` | `boolean` | `true` | Strip control chars from input |
| `injectionDetection` | `boolean` | `false` | **Advisory only**: logs suspected prompt-injection patterns and nothing acts on the result. Six literal patterns that paraphrase defeats; treat it as telemetry, not a control. `inputScanners` is what refuses |
| `strictSecurity` | `boolean` | `false` | If `true`, agent construction throws `AgentConfigurationError` when it has side-effectful tools but no `policyStore`. If `false`, the same case logs a warning. See [Security](#security-posture) |
| `outputType` | `"text" \| "json" \| "structured"` | `"text"` | |
| `reasoningMode` | `boolean` | `false` | Silent think-first pass before main loop |
| `reactMode` | `boolean` | `false` | Inject the `think` tool with ReAct scaffold |
| `sessionHistoryTurns` | `number \| null` | `null` | Cap history pulled from Redis (`null` = 20 turns) |
| `requireContext` | `boolean` | `false` | Fail if no `ragContext` provided |
| `retrievalTopK` | `number \| null` | `null` | RAG hook |
| `rerankEnabled` | `boolean \| null` | `null` | RAG hook |
| `ragContext` | `string \| null` | `null` | Inject as a "PROVIDED CONTEXT" system message |
| `inputScanners` | `InputScanner[]` | `[]` | `(text) => [text, isSafe, reason]`. The only input control that can refuse. `isSafe === false` throws `InputBlockedError`; **a scanner that throws also blocks** (fail-closed: a crashed scanner has not approved anything). To accept that risk, catch inside your scanner and return `[text, true, null]` |
| `outputScanners` | `OutputScanner[]` | `[]` | `(prompt, output) => [output, isSafe, reason]`, applied to model output |
| `traceAllTurns` | `boolean` | `true` | |
| `logToSession` | `boolean` | `true` | Persist tool summaries into session metadata |
| `toolApproval` | `Iterable<string>` | empty set | fnmatch patterns naming tools that need a **person** before they run. Empty = the gate never fires. See [Tool approval](tools.md#66--tool-approval-human-in-the-loop) |
| `approvalHandler` | `ToolApprovalHandler \| null` | `null` | `async (ToolApprovalRequest) => ToolApprovalDecision`. A tool named in `toolApproval` with no handler here is **denied**, not silently allowed |
| `approvalTimeout` | `number` | `30.0` | Seconds to wait for the handler. On expiry the call is denied. The default is browser/proxy-safe because a blocking handler holds the caller's connection open; a wait measured in hours needs Temporal or a refuse-and-resume handler |

### `HandoffConfig`

| Field | Type | Default |
|---|---|---|
| `transferHistory` | `boolean` | `true` |
| `summarizeHistory` | `boolean` | `true` |
| `summarizationMode` | `HistorySummarizationMode` | `HYBRID` |
| `recentMessages` | `number` | `3` |
| `summaryModel` | `string \| null` | `null` |
| `returnToParent` | `boolean` | `true` |
| `maxHandoffDepth` | `number` | `10` |

> **TS difference:** the field is `recentMessages`, the camelCase of the Python
> field `recent_messages` (the Python page calls it `recent_turns`, which is the
> name on `Handoff`, not on `HandoffConfig`).

### `RunnerConfig`

| Field | Type | Default |
|---|---|---|
| `defaultMaxTurns` | `number` | `25` |
| `defaultTimeout` | `number` | `300` |
| `persistState` | `boolean` | `false` (env `PERSIST_RUN_STATE`) |
| `stateTtl` | `number` | `86400` |
| `parallelToolCalls` | `boolean` | `true` |
| `maxParallelTools` | `number` | `5` |
| `toolTimeout` | `number` | `60` |
| `retryOnError` | `boolean` | `true` |
| `maxRetries` | `number` | `3` |
| `circuitBreakerThreshold` | `number` | `5` |
| `circuitBreakerCooldown` | `number` | `60` |
| `traceEnabled` | `boolean` | `true` |

---

## Security posture

Authorization in Continuum is **opt-in and fail-open by default**: `BaseAgent.policyStore`
is `null`, so an agent whose `policyStore` is unset
runs **every tool call unauthorized**. The access-control engine itself is solid
(deny-overrides, glob subjects/resources); it just isn't wired unless you wire it.

Two mechanisms make this safe:

**1. Construction-time visibility.** If an agent has side-effectful tools (names matching
`delete`, `send`, `pay`, `transfer`, `shell`, `exec`, `write_file`, ...) but no authorization
configured, construction logs a warning. Set `new AgentConfig({ strictSecurity: true })` to turn
that warning into an `AgentConfigurationError`; recommended for production.

**2. Fail-closed policies.** `PolicyStore` evaluates unmatched resources against
`defaultEffect` (`"allow"` by default, preserving historical behavior). Use the
`defaultDeny()` constructor so anything not explicitly allowed is blocked:

```ts
import { AgentConfig, BaseAgent } from "shyftlabs-continuum-ts/agent";
import { AccessPolicy, PolicyStore } from "shyftlabs-continuum-ts/core";
import type { ToolDefinition } from "shyftlabs-continuum-ts/llm";

declare const getOrder: ToolDefinition;
declare const refundOrder: ToolDefinition;

const store = PolicyStore.defaultDeny([
  new AccessPolicy({
    name: "reads",
    subjects: ["support"],
    resources: ["tool:get_*"],
    effect: "allow",
  }),
]);
// `get_order` / `refund_order` below are local function tools, which keep bare
// names. MCP tools are namespaced by default (`tool:<server>__<name>`), so a
// rule covering those needs `tool:*__get_*`; see docs/tools.md §6.5.

const agent = new BaseAgent({
  name: "support",
  instructions: "...",
  tools: [getOrder, refundOrder], // refund_order is NOT allowed → blocked
  policyStore: store,
  config: new AgentConfig({ strictSecurity: true }),
});
```

Resource prefixes: `tool:<name>`, `memory:<scope>`, `data:<label>`. Deny always overrides
allow. `RunContext.dataLabels` (e.g. `"pii"`) are passed as extra subjects, so a policy can
gate access based on data tainting the run.

> **TS difference:** `PolicyStore` and `AccessPolicy` live in `shyftlabs-continuum-ts/core`
> (Python `continuum.security.policy`).

---

## 5 · Types

All importable from `shyftlabs-continuum-ts/agent`.

### Enums

Python `str, Enum` classes become frozen objects of string constants plus a
union type of the same name: `EventType.RUN_START === "run_start"`, and a
variable typed `EventType` holds one of the wire strings.

```text
EventType
    RUN_START / RUN_END / RUN_ERROR
    AGENT_START / AGENT_END
    CONTENT_DELTA / CONTENT_COMPLETE
    ROUTING
    TOOL_CALL_START / TOOL_CALL_END / TOOL_CALL_ERROR
    HANDOFF_START / HANDOFF_END / HANDOFF_RETURN
    MEMORY_RETRIEVAL / MEMORY_STORAGE
    WORKFLOW_STEP / LOOP_ITERATION
    DECISION_STEP

ResponseStatus
    SUCCESS / ERROR / HANDOFF / TOOL_CALL / MAX_TURNS_REACHED / CANCELLED

RunStatus
    PENDING / RUNNING / WAITING_FOR_INPUT / WAITING_FOR_TOOL
    HANDOFF_PENDING / PAUSED / COMPLETED / FAILED / CANCELLED

MemoryScope          NB: this is the enum exported from shyftlabs-continuum-ts/agent
    SHARED / USER / AGENT / CONVERSATION
                     shyftlabs-continuum-ts/memory's MemoryScope is a class: a different type

MergeStrategy
    CONCATENATE / LLM_SUMMARIZE / STRUCTURED / FIRST_SUCCESS

FailStrategy
    FAIL_FAST / CONTINUE_ON_ERROR / REQUIRE_ALL

TerminationType
    LLM_DECISION / TOOL_CALL / OUTPUT_MATCH / CUSTOM / SYSTEM_ONE_CLASSIFIER

HistorySummarizationMode
    FULL / SUMMARY / RECENT_N / HYBRID
```

The umbrella `shyftlabs-continuum-ts` exports the agent enum as `AgentMemoryScope`
(its `MemoryScope` is the memory one), as the Python package root does.

### Key dataclasses

#### `Handoff`
```ts
import { Handoff, HistorySummarizationMode } from "shyftlabs-continuum-ts/agent";

new Handoff({
  targetAgent: "billing",
  description: "Anything about invoices.",
  condition: null, // string | (input) => boolean | null
  transferHistory: true,
  summarizeHistory: true,
  summarizationMode: HistorySummarizationMode.HYBRID,
  recentTurns: 3,
  returnToParent: true,
});
```

#### `Route` (used by `RouterAgent`)
```ts
import { Route } from "shyftlabs-continuum-ts/agent";

new Route({ agentName: "billing-agent", description: "Billing", condition: null, priority: 0 });
```

#### `RunContext`
Carries `runId`, `sessionId`, `userId`, `traceId`, `parentSpanId`,
`agentStack`, `handoffChain`, `retrievedMemories`, `maxTurns`,
`metadata`, `tags`, `usage`. The runner constructs one for you, but you
can pass a pre-built `RunContext` to `runner.run(agent, input, { context })`.

#### `AgentResponse`
What `runner.run()` returns. Notable fields:

- `content: string`: final assistant message
- `structuredOutput: unknown`: the validated data, populated if `outputSchema` is set
- `structuredOutputError: string | null`: why no valid structured output was produced
- `toolCalls: ToolCall[] | null`
- `toolResults: Record<string, unknown>[] | null`
- `runArtifacts: Record<string, unknown> | null`: UI widgets / structured tool data
- `handoff: HandoffData | null` and `handoffResult: HandoffResult | null`
- `messages: Record<string, unknown>[]`: full message tape (OpenAI wire shape)
- `usage: TokenUsage`: `promptTokens`/`completionTokens`/`totalTokens`/`modelUsage`
- `latencyMs: number`, `turnCount: number`, `agentsUsed: string[]`,
  `handoffChain: string[]`
- `traceId: string | null`, `spanId: string | null`
- `error: string | null`, `errorType: string | null`

`response.toDict()` returns the Python-compatible snake_case JSON.

#### `AgentEvent` (streaming)
`type: EventType`, `agentName`, `runId`, `data: Record<string, unknown>`,
`timestamp`, `traceId`, `spanId`. Keys inside `data` stay snake_case
(`data.tool_name`), byte-identical to Python's events.

#### `RunState` (durable; stored by `RunStateManager`)
`runId`, `sessionId`, `userId`, `currentAgent`, `agentStack`,
`entryAgent`, `messages`, `pendingToolCalls`, `handoffChain`,
`currentHandoff`, `status`, `turnCount`, `maxTurns`, `metadata`,
`traceId`, `parentSpanId`, `usage`. The stored JSON uses Python's
snake_case keys, so a Python process can resume a TS run and back.

#### `TokenUsage`
`promptTokens`, `completionTokens`, `totalTokens`,
`modelUsage: Record<string, Record<string, number>>`.

### ID generators

```ts
import { generateHandoffId, generateRunId } from "shyftlabs-continuum-ts/agent";

generateRunId(); //     "run_<16-hex>"
generateHandoffId(); // "handoff_<12-hex>"
```

---

## 6 · Workflow agents

All workflow agents are themselves `BaseAgent` subclasses, so they nest
arbitrarily. Each ships with a `create*` factory plus a config class.
Factories take the name and the child agent(s) positionally, then an options
object.

### `SequentialAgent`

Pipe agents: each one's output feeds the next.

```ts
import { type BaseAgent, createSequentialAgent, FailStrategy } from "shyftlabs-continuum-ts/agent";

declare const researcher: BaseAgent;
declare const writer: BaseAgent;
declare const editor: BaseAgent;

const pipeline = createSequentialAgent("content-pipeline", [researcher, writer, editor], {
  passFullHistory: false, // default: only last output forwards
  failStrategy: FailStrategy.FAIL_FAST,
});
```

### `ParallelAgent`

Run agents concurrently, merge results.

```ts
import {
  type BaseAgent,
  createParallelAgent,
  FailStrategy,
  MergeStrategy,
} from "shyftlabs-continuum-ts/agent";

declare const a: BaseAgent;
declare const b: BaseAgent;
declare const c: BaseAgent;

const fanout = createParallelAgent("fanout", [a, b, c], {
  mergeStrategy: MergeStrategy.LLM_SUMMARIZE, // also CONCATENATE / STRUCTURED / FIRST_SUCCESS
  failStrategy: FailStrategy.CONTINUE_ON_ERROR,
  timeout: 300,
});
```

### `LoopAgent`

Run an inner agent in a loop until a termination condition fires.

```ts
import { type BaseAgent, createLoopAgent, TerminationType } from "shyftlabs-continuum-ts/agent";

declare const worker: BaseAgent;

const iterate = createLoopAgent("iterate-until-done", worker, {
  terminationType: TerminationType.LLM_DECISION,
  maxIterations: 10,
  terminationPrompt: "Reply COMPLETE if done, CONTINUE otherwise.",
  // ...or terminationTool: "finish" / terminationPattern: "^DONE" / terminationCondition: fn
});
```

The `LLM_DECISION` check is shown the original task, the last three
iterations and the current output. It stops only when the reply opens
with the word `COMPLETE` (markdown or a bullet before it is fine);
`INCOMPLETE`, `NOT COMPLETE` or anything else runs another iteration, up
to `maxIterations`. Its `maxTokens` is set on `TerminationConfig`:

```ts
import { type BaseAgent, LoopAgent, TerminationConfig, TerminationType } from "shyftlabs-continuum-ts/agent";

declare const worker: BaseAgent;

const iterate = new LoopAgent({
  name: "iterate-until-done",
  agent: worker,
  termination: new TerminationConfig({
    type: TerminationType.LLM_DECISION,
    maxIterations: 10,
    decisionMaxTokens: null, // null = DEFAULT_LLM_MAX_TOKENS
  }),
});
```

`terminationPattern` uses Python regex syntax, so one pattern string works in
both SDKs.

With `TerminationType.SYSTEM_ONE_CLASSIFIER`, a System One classifier is
asked instead whether the task is complete, and the loop stops at
P(complete) ≥ `systemOneThreshold` (default 0.5). See
[system-one.md §5.2](system-one.md#52--loopagent).

> **Judging calls and `maxTokens`.** Every judging call in these
> workflows (loop check, critique, supervisor score, LLM route) defaults to
> `DEFAULT_LLM_MAX_TOKENS` (`settings.defaultLlmMaxTokens`). On a reasoning
> model the hidden reasoning is counted against `max_tokens`, and a small cap
> returns an empty or cut reply: measured on `gemini-2.5-flash`, a cap of 20
> left the loop check empty every time. If you set a cap, leave room for the
> reasoning.

### `ReflectionAgent`

Run, critique, retry, until a critic agent passes the output.

```ts
import { type BaseAgent, createReflectionAgent } from "shyftlabs-continuum-ts/agent";

declare const writer: BaseAgent;

const selfImproving = createReflectionAgent("self-improving", writer, {
  critiquePrompt: null, //  uses default
  maxReflections: 2,
  reflectionModel: null, // defaults to writer's model
});
```

The critic is sent the original request, then the draft, then the
critique prompt. A reply that opens with `PASS` passes; anything else is
treated as `NEEDS IMPROVEMENT` and retried with the feedback. If the
critique call fails or comes back empty, the draft is returned
unverified, with a `WARNING`, and not retried.

The critique call's `maxTokens` is set on `ReflectionConfig`:

```ts
import { type BaseAgent, ReflectionAgent, ReflectionConfig } from "shyftlabs-continuum-ts/agent";

declare const writer: BaseAgent;

const selfImproving = new ReflectionAgent({
  name: "self-improving",
  agent: writer,
  reflectionConfig: new ReflectionConfig({
    maxReflections: 2,
    reflectionMaxTokens: null, // null = DEFAULT_LLM_MAX_TOKENS
  }),
});
```

With `new ReflectionConfig({ verdictMode: "system_one_classifier" })`, a System
One classifier is asked first and may only pass a draft, at P(pass) ≥
`systemOnePassThreshold` (default 0.9); anything else goes to the
critic as before. See [system-one.md §5.3](system-one.md#53--reflectionagent-and-supervisedsequentialagent).

`generateCritiquePrompt(userQuery, llmClient, { model, temperature, maxTokens })`
produces a query-specific critique prompt programmatically. `maxTokens: null`
uses `DEFAULT_LLM_MAX_TOKENS`.

### `RouterAgent`

LLM-driven routing to one of several specialists.

```ts
import { createRouterAgent } from "shyftlabs-continuum-ts/agent";

const router = createRouterAgent(
  "triage",
  [
    ["billing-agent", "Billing & payment issues"],
    ["technical-agent", "Technical support"],
    ["sales-agent", "Sales / pricing inquiries"],
  ],
  {
    fallback: "general-agent",
    strategy: "hybrid", // "llm" | "rule_based" | "hybrid" | "system_one_classifier"
    model: null,
  },
);
```

With `"llm"` or `"hybrid"`, the LLM's reply selects a route only when it
names exactly one route by its whole name. Markdown, quotes and a short
explanation around the name are fine. A plain `none` selects no route.
An empty reply, a fragment such as `technical`, or a reply naming
several routes also selects no route, and logs a `WARNING`. With no
route, the request goes to `fallback`.

The routing call's `maxTokens` is set on `RouterConfig`:

```ts
import { Route, RouterAgent, RouterConfig } from "shyftlabs-continuum-ts/agent";

const router = new RouterAgent({
  name: "triage",
  routes: [
    new Route({ agentName: "billing-agent", description: "Billing & payment issues" }),
    new Route({ agentName: "technical-agent", description: "Technical support" }),
  ],
  fallbackAgentName: "general-agent",
  routerConfig: new RouterConfig({
    routingStrategy: "hybrid",
    routingMaxTokens: null, // null = DEFAULT_LLM_MAX_TOKENS
  }),
});
```

With `routingStrategy: "system_one_classifier"`, a System One classifier
picks the route instead of the LLM; `systemOneMinConfidence` sends a
low-confidence route to `fallbackAgentName`. See
[system-one.md §5.1](system-one.md#51--routeragent).

`router.addRoute(new Route({ ... }))` / `router.removeRoute("billing-agent")`
manage routes at runtime. You can also pass `customRouter: fn` to
override the LLM with deterministic logic.

### `PlannerAgent`

Decompose a goal into steps and execute them. Two modes:

- **Single-agent**: one `agent` plays every step
- **Agent-pool**: an LLM picks a specialist from `agents: [...]` for each step

```ts
import { type BaseAgent, createPlannerAgent, FailStrategy } from "shyftlabs-continuum-ts/agent";

declare const researcher: BaseAgent;
declare const coder: BaseAgent;
declare const reviewer: BaseAgent;

const planner = createPlannerAgent("planner", {
  agents: [researcher, coder, reviewer],
  instructions: "You are a planning agent.",
  maxSteps: 10,
  enableReplanning: false,
  replanOnFailure: true,
  planningModel: null,
  failStrategy: FailStrategy.FAIL_FAST,
  strictAgentPool: false, // throw if the LLM picks a non-pool agent
});
```

### `DebateAgent`

Pro / con / judge synthesis pattern.

```ts
import { createDebateAgent } from "shyftlabs-continuum-ts/agent";

const debate = createDebateAgent("debate", {
  topicDescription: "...",
  proStance: "Argue in favor.",
  conStance: "Argue against.",
  judgeInstructions: null, // default judge prompt
  summariseArguments: false,
  summariseModel: null,
  truncateChars: 2000,
});
```

Pro and con run in parallel; the judge synthesizes a verdict.

The judge receives an excerpt of each side, not necessarily the whole
argument, and `truncateChars` sets the limit. What happens to a side
over the limit depends on `summariseArguments`:

| `summariseArguments` | a side over `truncateChars` | cost |
|---|---|---|
| `false` (default) | cut to its first `truncateChars` characters | none |
| `true` | condensed by its own side into 3-5 bullet points | one LLM call per side over the limit, run in parallel |

A side within the limit reaches the judge verbatim in both modes, and
`truncateChars: null` removes the limit (with `summariseArguments: true`,
it summarises every side).

The default cut is a plain character slice, so it drops the *end* of each
argument, which is usually where a case lands its conclusion. In a live
run the judge saw 49% of one side and 58% of the other. When the cut
removes anything it is logged at `INFO`:

```
DebateAgent 'debate': judge sees pro 2000 of 4056 chars, con 2000 of 3436 chars (truncate_chars=2000; ...)
```

When the verdict matters, use `summariseArguments: true`: each side keeps
what it considers its strongest points, rather than whatever fits in the
first 2000 characters. `summariseModel` picks a cheaper model for it,
and defaults to the debate's own. With no LLM client available it falls
back to the cut, and logs a warning.

Character counts are Python `len()` (code points), so a cut lands on the same
character in both SDKs, also for emoji and other astral characters.

### `ScatterAgent`

LLM splits the input into N focused sub-tasks (one per branch),
runs all branches concurrently, merges results.

```ts
import {
  type BaseAgent,
  createScatterAgent,
  FailStrategy,
  MergeStrategy,
} from "shyftlabs-continuum-ts/agent";

declare const a: BaseAgent;
declare const b: BaseAgent;
declare const c: BaseAgent;

const scatter = createScatterAgent("scatter", [a, b, c], {
  inputSlices: null, // let the LLM split, or pass pre-cut slices
  mergeStrategy: MergeStrategy.LLM_SUMMARIZE,
  failStrategy: FailStrategy.CONTINUE_ON_ERROR,
  splitModel: null,
  timeout: 300,
});
```

### `SupervisedSequentialAgent`

Sequential pipeline with an LLM quality gate per step. If a step scores
below `qualityThreshold` it retries up to `maxRetries`.

```ts
import { type BaseAgent, createSupervisedAgent } from "shyftlabs-continuum-ts/agent";

declare const step1: BaseAgent;
declare const step2: BaseAgent;
declare const step3: BaseAgent;

const supervised = createSupervisedAgent("supervised", [step1, step2, step3], {
  qualityThreshold: 0.7,
  maxRetries: 2,
  supervisorModel: null,
  passFullHistory: false,
});
```

If the supervisor can't score a step (the call fails, there's no LLM
client, or the reply has no readable `SCORE`), the output is kept and
not retried. It's logged as unscored at `WARNING`, and the step span
records `scored: False`. `Score: 0.8`, `**SCORE:** 0.8` and similar
formats are all read.

The scoring call's `maxTokens` is set on `SupervisedConfig`:

```ts
import type { BaseAgent } from "shyftlabs-continuum-ts/agent";
import { SupervisedConfig, SupervisedSequentialAgent } from "shyftlabs-continuum-ts/agent/workflow";

declare const step1: BaseAgent;
declare const step2: BaseAgent;
declare const step3: BaseAgent;

const supervised = new SupervisedSequentialAgent({
  name: "supervised",
  agents: [step1, step2, step3],
  supervisedConfig: new SupervisedConfig({
    qualityThreshold: 0.7,
    maxRetries: 2,
    supervisorMaxTokens: null, // null = DEFAULT_LLM_MAX_TOKENS
  }),
});
```

`new SupervisedConfig({ verdictMode: "system_one_classifier" })` adds the same
System One fast path as `ReflectionAgent`: a step is accepted without a
supervisor call at P(pass) ≥ `systemOnePassThreshold` (default 0.9),
and scored by the supervisor otherwise.

> **TS difference:** the `DebateAgent`, `ScatterAgent` and
> `SupervisedSequentialAgent` classes and their config classes are exported from
> `shyftlabs-continuum-ts/agent/workflow` (Python `continuum.agent.workflow`); all nine
> `create*` factories are exported from `shyftlabs-continuum-ts/agent`. The subpath also
> has the DAG workflow (`createDagAgent`, `DAGAgent`).

---

## 7 · Handoffs

Define them on the source agent:

```ts
import { BaseAgent, Handoff, HistorySummarizationMode } from "shyftlabs-continuum-ts/agent";

const triage = new BaseAgent({
  name: "triage",
  instructions: "Route customer requests.",
  handoffs: [
    new Handoff({
      targetAgent: "billing",
      description: "Anything about invoices, refunds, payments.",
      transferHistory: true,
      summarizeHistory: true,
      summarizationMode: HistorySummarizationMode.HYBRID,
      recentTurns: 3,
      returnToParent: true,
    }),
    new Handoff({ targetAgent: "technical", description: "Bugs, errors, outages." }),
  ],
});
```

Then **register both source and target** with the runner:

```ts
import { AgentRunner, type BaseAgent } from "shyftlabs-continuum-ts/agent";

declare const triage: BaseAgent;
declare const billing: BaseAgent;
declare const technical: BaseAgent;

const runner = new AgentRunner({ agentRegistry: { billing, technical } });
runner.registerAgent(triage);
await runner.run(triage, "I want a refund for invoice 1234");
```

The framework injects a hidden `handoff_to_<target>` tool per handoff,
detects when the LLM invokes it, summarizes history per the
`summarizationMode`, and recursively runs the target. Cycles, depth
overflow, missing targets, and disallowed handoffs all throw typed
errors (see Section 9).

`HandoffManager` (`import { HandoffManager } from "shyftlabs-continuum-ts/agent"`)
exposes `validateHandoff()`, `detectCycle()`, and `prepareHandoff()`
if you want to drive handoffs manually.

---

## 8 · State persistence

`import { getGlobalStateManager, initializeGlobalStateManager, RunStateManager } from "shyftlabs-continuum-ts/agent";`

If `RunnerConfig.persistState` is `true`, `RunState` is written to Redis with
TTL `stateTtl`. This is intended to support pause/resume of long runs
(e.g. a workflow waiting on tool output) across processes. The default
state manager uses the same Redis instance configured for sessions.

Disabled by default (`persistState: false`): enable it globally with the
`PERSIST_RUN_STATE` env flag, or per-runner with
`new RunnerConfig({ persistState: true })`. Leaving it off avoids a Redis write
(and a connection attempt when Redis is unavailable) on every run.

The keys and the JSON are the Python ones, so a run persisted by one SDK can
be loaded by the other (see [`interop.md`](interop.md)).

---

## 9 · Exception hierarchy

All extend `OrchestratorError` (from `shyftlabs-continuum-ts/core`). Importable from
`shyftlabs-continuum-ts/agent`. Constructors take the Python positional arguments and then
one options object (`{ agentName, runId, traceId, context, originalError }`); a class whose
Python arguments are all named takes only the options object;
`error.name` is the Python class name.

```
AgentError                                    # base for agent errors
├── AgentNotFoundError({ agentName, ... })
├── AgentConfigurationError(message, { configKey, ... })
├── AgentExecutionError(message, { turn, ... })
├── AgentTimeoutError(message, { timeout, ... })
├── MaxTurnsExceededError({ maxTurns, currentTurn, ... })
└── AgentToolError(message, { toolName, toolArgs, ... })

HandoffError(message, { fromAgent, toAgent, handoffId, ... })
├── HandoffNotAllowedError
├── HandoffDepthExceededError({ currentDepth, maxDepth, ... })
├── HandoffTargetNotFoundError({ fromAgent, toAgent, ... })
└── HandoffCycleDetectedError({ fromAgent, toAgent, agentStack, ... })

WorkflowError(message, { workflowType, step, ... })
├── SequentialWorkflowError(message, { failedAgent, ... })
├── ParallelWorkflowError(message, { failedAgents, ... })
├── LoopWorkflowError(message, { iteration, ... })
├── LoopMaxIterationsError({ maxIterations, ... })
├── RouterError(message, { inputText, ... })
└── NoRouteFoundError({ message, availableRoutes, ... })

RunStateError
├── RunStateNotFoundError({ runId, ... })
└── RunStatePersistenceError
```

> **TS difference:** `HandoffCycleDetectedError` is exported from
> `shyftlabs-continuum-ts/agent` too (Python only has it in `continuum.agent.exceptions`).
> Check a class with `instanceof`; `error.toDict()` gives the Python error
> payload, including `error_code`.

---

## 10 · Hooks & lifecycle

```ts
import { BaseAgent } from "shyftlabs-continuum-ts/agent";

const agent = new BaseAgent({
  name: "my-agent",
  instructions: "...",
  onStart: (agent, ctx) => console.log("start", agent.name),
  onToolCall: (agent, name, args) => console.log("tool", name),
  onHandoff: (agent, target, data) => console.log("->", target),
  onEnd: (agent, ctx) => console.log("end", agent.name),
  onError: (agent, err, ctx) => console.log("err", err.message),
});
```

Hooks run synchronously inside the runner. Keep them lightweight; for
heavy work use `observe()` (see [`observability.md`](observability.md)) or push
to a queue.

---

## 11 · Common patterns

**Structured output**

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";
import { defineOutputSchema } from "shyftlabs-continuum-ts/llm";
import { z } from "zod";

const Plan = defineOutputSchema(
  "Plan",
  z.object({ intent: z.string(), steps: z.array(z.string()) }),
);

const runner = new AgentRunner();
const agent = new BaseAgent({ name: "planner", instructions: "...", outputSchema: Plan });
const resp = await runner.run(agent, "...");
const plan = resp.structuredOutput as z.infer<typeof Plan.schema> | null;
```

How the schema is held depends on the provider: OpenAI and Gemini receive it as a
native `response_format`, and Anthropic gets it as a forced tool call. Providers
that can express neither fall back to asking for the shape in the prompt and
parsing the answer back out, which is retried, not guaranteed. Each LLM call
logs which of the two is in force, and `outputSchemaStrict: true` turns a
failure to produce a valid instance into a `StructuredOutputError` instead of a
`null` in `structuredOutput`.

> **TS difference:** pydantic models become zod object schemas named with
> `defineOutputSchema(name, schema)`; the name plays the role of the model's
> `__name__` in the JSON schema sent to the provider. `structuredOutput` holds the
> validated plain object (Python: a model instance). Use zod 3.

**RAG injection**

```ts
import { AgentConfig, BaseAgent } from "shyftlabs-continuum-ts/agent";

declare const retrievedDocs: string;

const agent = new BaseAgent({
  name: "rag-agent",
  instructions: "Answer using PROVIDED CONTEXT only.",
  config: new AgentConfig({ ragContext: retrievedDocs, requireContext: true }),
});
```

**Per-tier instruction modifier**

The runner resolves the system prompt without a `RunContext`, as Python does: modifiers receive
`null`, `{date}`, `{agent_name}` and `templateVars` slots are filled, and `{user_id}`,
`{session_id}` and `{run_id}` become empty strings. Run `metadata`, `userId` and `sessionId` never
reach modifiers or templates, so take per-run values from a closure (or build the agent per request).

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";

function adaptiveAgent(tier: string): BaseAgent {
  return new BaseAgent({
    name: "adaptive",
    instructions: "You are helping {user_name}.",
    templateVars: { user_name: "Alice" },
    instructionModifiers: [
      (prompt) => (tier === "enterprise" ? `${prompt}\nThis is an enterprise account. SLA priority.` : prompt),
    ],
  });
}
await new AgentRunner().run(adaptiveAgent("enterprise"), "...");
```

**Streaming with tool events**

```ts
import { AgentRunner, BaseAgent, EventType } from "shyftlabs-continuum-ts/agent";

declare const runner: AgentRunner;
declare const agent: BaseAgent;

for await (const ev of runner.runStream(agent, "...")) {
  if (ev.type === EventType.CONTENT_DELTA) {
    process.stdout.write(String(ev.data.content));
  } else if (ev.type === EventType.TOOL_CALL_START) {
    console.log(`\n[tool: ${String(ev.data.tool_name)}]`);
  }
}
```

---

## 12 · Gotchas

- **Agent registry**: handoff targets must be registered with the runner
  (`runner.registerAgent(target)` or via `agentRegistry: {...}`),
  otherwise you get `HandoffTargetNotFoundError`.
- **`MemoryScope` namespace**: the enum exported from
  `shyftlabs-continuum-ts/agent` is the one you pass to `AgentMemoryConfig`. The
  *class* `MemoryScope` in `shyftlabs-continuum-ts/memory` (re-exported by the umbrella
  as `MemoryScope`; the agent enum is `AgentMemoryScope` there) isn't
  interchangeable.
- **Hook signatures**: hooks are typed `(...) => void` and called without
  `await`. An `async` hook type-checks (TypeScript lets a Promise-returning
  function stand in for a `void` one), but the runner does not wait for it and
  a rejection is unhandled. Do async work in a fire-and-forget call with its
  own `.catch()`.
- **Streaming + tools**: tool calls in streaming mode emit
  `TOOL_CALL_START` / `_END` events but the `CONTENT_DELTA` stream
  pauses while a tool runs.
- **`new AgentMemoryConfig()` defaults to `searchMemories: true` /
  `storeMemories: true`**: disable explicitly if you don't have
  Qdrant/mem0 running.
- **Event data keys are snake_case** (`ev.data.tool_name`, not `toolName`),
  because the payloads are the Python wire format.
- **Config objects are read at construction**: defaults such as
  `settings.defaultLlmModel` and `PERSIST_RUN_STATE` are captured when the
  `BaseAgent` / `RunnerConfig` is built, not on each run.
