# Continuum Developer Guide

---

## 1. BaseAgent

### Default configuration (`AgentConfig` and `AgentMemoryConfig`)

```ts
import { AgentConfig, AgentMemoryConfig, BaseAgent } from "shyftlabs-continuum-ts";

const agent = new BaseAgent({
  name: "my-agent",
  instructions: "...",
  memoryConfig: new AgentMemoryConfig({ searchMemories: true, storeMemories: true }),
  config: new AgentConfig({ logToSession: true, sessionHistoryTurns: null }),
});
```

**Memory (default):**

- `searchMemories: true`: looks up `long-term memories` before responding
- `storeMemories: true`: saves `long-term memories` after responding

**Session (default):**

- `logToSession: true`: saves to session history (`short-term memory`)
- `sessionHistoryTurns: null`: loads the last 20 turns of history (`short-term memory`)

> **TS difference:** options are camelCase (`sessionHistoryTurns`, Python `session_history_turns`).
> `AgentConfig.toDict()` and everything persisted keep Python's snake_case keys.

### `sessionHistoryTurns` behaviour

| Value            | Behavior                                    |
| ---------------- | ------------------------------------------- |
| `null` (default) | load last **20** turns from Redis           |
| `0`              | **skip** the Redis call entirely: load nothing |
| `5`              | load last **5** turns from Redis            |

---

## 2. Run an agent

### You must create a session before calling `runner.run()`

If you want session history to work (load prior turns, save new ones), you must create the session
first. Without it, the agent runs statelessly: messages silently fail to save and history is not loaded.

```ts
import "shyftlabs-continuum-ts/session-redis"; // registers the "redis" session provider
import { AgentRunner, BaseAgent, getContainer } from "shyftlabs-continuum-ts";
import { bindPrincipal } from "shyftlabs-continuum-ts/session";

const agent = new BaseAgent({ name: "my-agent", instructions: "Be helpful." });
const runner = new AgentRunner();
const sessionClient = getContainer().sessionClient;
if (!sessionClient) throw new Error("sessions are disabled (SESSION_ENABLED=false)");

// Step 0: bind the caller's verified identity, where you authenticated them.
//         A session records an owner, and will not be read or written by a
//         caller who has not said who they are.
const response = await bindPrincipal("user-123", async () => {
  // Step 1: create session
  const sessionId = await sessionClient.getOrCreateSession(
    null, // sessionId: computed, see below
    "user-123", // userId
    "conv-456", // conversationId: optional, see below
  );

  // Step 2: run
  return runner.run(agent, "Hello!", { sessionId, userId: "user-123" });
});
console.log(response.content);
```

> If you pass a `sessionId` that was never created, the runner will not crash, but messages will
> silently fail to save and history will not load. (`requireSession: true` in the run options, or
> `strict_sessions: true` in `SessionConfig`, turns this into a `SessionNotCreatedError`.)

> Bind an id you **verified** (from a token), not one the caller sent you; otherwise the ownership check
> compares an attacker-supplied value against itself. Sessions created without a `userId` have no owner
> and need no principal. Full details in [Session → §11](session.md#11--session-ownership).

> **TS difference:** Python's `with bind_principal(...)` block becomes `bindPrincipal(principal, fn)`,
> which returns `fn()`'s result; the principal follows every `await` inside `fn` through
> `AsyncLocalStorage`. `getOrCreateSession` takes its three ids positionally, in Python's order
> (`session_id`, `user_id`, `conversation_id`).

### How `session_id` is computed

`getOrCreateSession()` computes a deterministic session ID based on what you pass:

| Arguments                     | Computed `session_id`             |
| ----------------------------- | --------------------------------- |
| explicit `sessionId`          | used as-is                        |
| `conversationId` + `userId`   | `c:{conversation_id}:u:{user_id}` |
| `userId` only                 | `u:{user_id}`                     |
| neither                       | random UUID                       |

The derivation is identical to Python's (checked by the `session/identity` conformance cases), so a
Python process and a TypeScript process compute the same id for the same user and conversation.

Note these ids are **derivable**: anyone who knows a user id can construct that user's session id. Set
`SESSION_HASH_IDS=true` to derive them as an HMAC instead (`s_<hex>`), which keeps the determinism above
while making the id impossible to compute without the deployment secret. Both SDKs make the same HMAC
id from the same `SESSION_ID_SECRET`. See [Session → §11](session.md#11--session-ownership).

### What is `conversationId`

Take a chatbot as an example: if you have multiple chat windows, use `conversationId` to keep separate
chat windows per user:

- Without `conversationId`: one session per user (`u:{user_id}`); all conversations share the same history
- With `conversationId`: one session per conversation (`c:{conversation_id}:u:{user_id}`); each
  conversation has its own isolated history

**You need to choose `conversationId` for your project:**

- Chat UI projects (e.g. multiple chat windows per user): generate `conversationId` on the backend
  when the user creates a new conversation (`POST /conversations`), and return only the
  `conversationId` to the frontend. The frontend passes it back with each message.
  `getOrCreateSession` uses `conversationId` and `userId` to generate the `sessionId` the first time.
- Non-chat projects (task-based, webhook-triggered, background jobs): there is no chat window. Use your
  natural entity ID (e.g. ticket ID, invoice ID, job ID) as `conversationId`. Generate it on the backend
  at entity creation time. Each independent task gets its own session ID; never reuse session IDs across
  unrelated tasks.

---

## 3. Workflow Agents

### Session saving

Every workflow agent (Sequential, Parallel, Loop, Reflection) calls `runner.run()` one or more times
internally, once per sub-agent or iteration. By default, `runner.run()` auto-saves each turn to session
history, which would result in noisy intermediate turns the user never saw.

To prevent this, every workflow agent must:

**1. Set** `context.suppressSessionLog = true` **at the start of** `execute()`

```ts
import { type AgentResponse, BaseAgent, type RunContext } from "shyftlabs-continuum-ts/agent";
import type { WorkflowRunner } from "shyftlabs-continuum-ts/agent/workflow";

class MyWorkflow extends BaseAgent {
  worker = new BaseAgent({ name: "worker", instructions: "Do the work." });

  async execute(inputText: string, runner: WorkflowRunner, context: RunContext): Promise<AgentResponse> {
    context.suppressSessionLog = true; // blocks auto-saving for all sub-agent runs
    // ...
    const response = await runner.run(this.worker, inputText, {
      context, // the same context is passed to every runner.run()
    });
    return response;
  }
}
```

The same `context` object is passed to every `runner.run()` call. When a run finishes, the run finalizer
checks `context.suppressSessionLog` and skips saving if it is `true`.

**2. Call `saveTurn()` once at the end**

```ts
import type { AgentRunner, RunContext } from "shyftlabs-continuum-ts/agent";

declare const runner: AgentRunner, context: RunContext, inputText: string, finalOutput: string;

await runner.saveTurn(
  context.sessionId ?? "", // the session
  inputText, // what the user originally sent
  finalOutput, // what the user actually sees
);
```

This saves exactly one clean turn (the original input and the final output) to session history.

> **If you build a custom workflow agent, you must follow the same pattern.** Forgetting
> `suppressSessionLog = true` will cause every sub-agent turn to be saved to session history.

> **TS difference:** `saveTurn(sessionId, userMessage, assistantMessage, { agent })` takes its three
> strings positionally. Pass `{ agent }` to let that agent's memory config extract long-term facts.

### Deciding which agent's output is the final response

In a multi-agent workflow, you must explicitly decide which agent's output is the user-facing final
response: this is what you pass to `saveTurn()`.

Two common patterns:

**Pipeline (e.g. Sequential):** agents run one after another, each passing output to the next. The
*last* agent produces the final response:

```ts
import type { AgentResponse, AgentRunner } from "shyftlabs-continuum-ts/agent";

declare const runner: AgentRunner, sessionId: string, userInput: string;
declare const lastAgentResponse: AgentResponse;

await runner.saveTurn(sessionId, userInput, lastAgentResponse.content);
```

**Handoff / Router:** sub-agents do work and their results are injected back into the top-level
agent's message list. The top-level agent then synthesizes its own final response, so the *top-level
agent's* output is what to save, not the sub-agents' intermediate results:

```ts
import type { AgentResponse, AgentRunner } from "shyftlabs-continuum-ts/agent";

declare const runner: AgentRunner, sessionId: string, userInput: string;
declare const topLevelAgentResponse: AgentResponse;

await runner.saveTurn(sessionId, userInput, topLevelAgentResponse.content);
```

> If you save an intermediate agent's output by mistake, session history will contain turns the user
> never saw, and future turns will load them as prior context.

### Built-in workflow implementations

Built-in workflow agents live in `packages/agent/src/workflow/`:

```
sequential.ts  parallel.ts  loop.ts  reflection.ts
planner.ts     router.ts    scatter.ts  supervised.ts  debate.ts  dag.ts
```

The classes and `create*Agent` factories are exported from `shyftlabs-continuum-ts/agent` (and
`shyftlabs-continuum-ts/agent/workflow`). `playground/gateway-multi-agent-shop/` shows them in use.

### Build your own workflow instead of using built-ins

We recommend defining your own workflows on `BaseAgent` directly, rather than relying only on the
built-in workflow agents, because workflows are closely tied to your project's business logic. A custom
agent gives you full control over the flow, session saving, and memory behaviour. You may want some
agents to be stateless and others stateful in one workflow; control that yourself, based on your
project's actual requirements.

**Example: a `ParallelCoordinatorAgent`**

Instead of using `ParallelAgent` directly, the multi-agent pet shop defines a custom `BaseAgent`
subclass that orchestrates the parallel search and synthesis steps itself:

```ts
import {
  type AgentResponse,
  BaseAgent,
  type BaseAgentInit,
  createRunContext,
  type ParallelAgent,
  type RunContext,
} from "shyftlabs-continuum-ts/agent";
import type { WorkflowRunner } from "shyftlabs-continuum-ts/agent/workflow";

class ParallelCoordinatorAgent extends BaseAgent {
  constructor(
    init: BaseAgentInit,
    private readonly parallel: ParallelAgent,
    private readonly synthesiser: BaseAgent,
  ) {
    super(init);
  }

  async execute(inputText: string, runner: WorkflowRunner, context: RunContext): Promise<AgentResponse> {
    context.suppressSessionLog = true;

    // Step 1: run parallel workers with a fresh stateless context (no history, no save)
    const parallelCtx = createRunContext({
      userId: context.userId,
      conversationId: context.conversationId,
    });
    const parallelResult = await this.parallel.execute(inputText, runner, parallelCtx);

    // Step 2: the synthesiser builds the user-facing reply using session history + memory.
    // suppressSessionLog blocks auto-save; the context carries sessionId, so the message
    // builder loads history and memory normally.
    const synthesisInput = `${inputText}\n\nFindings:\n${parallelResult.content}`;
    const final = await runner.run(this.synthesiser, synthesisInput, { context });

    // Step 3: save one clean turn
    if (context.sessionId) await runner.saveTurn(context.sessionId, inputText, final.content);
    return final;
  }
}
```

This gives the parallel workers (a Parallel workflow over several base agents) a clean stateless
context (no Redis calls) while the synthesiser (a base agent) still loads session history and memory,
something the built-in `ParallelAgent` cannot do out of the box.

> **TS difference:** Python declares the sub-agents as dataclass fields (`synthesiser: BaseAgent | None
> = None`); in TypeScript pass them to the constructor. The runner treats any agent whose class defines
> `execute()` as a workflow agent and calls it instead of the plain turn loop.

---

## 4. Long-term Memory Management (mem0)

### Controlling what gets stored

**`storeMemories`**: master on/off switch. If `false`, nothing goes to mem0.

**`extractionPrompt`**: tells mem0 what facts to extract from the conversation. By default mem0
decides. Override it to be specific:

```ts
import { AgentMemoryConfig } from "shyftlabs-continuum-ts";

const memoryConfig = new AgentMemoryConfig({
  storeMemories: true,
  extractionPrompt:
    "Only extract long-term facts about the user's pets, animal preferences, " +
    "and dietary needs. Do NOT store transient actions like adding to cart or searches.",
});
```

**`preStoreFilter`**: gates each extracted fact before it is written. Facts the filter does not
return are **never stored**. Use it to remove PII or irrelevant facts that slipped through extraction:

```ts
import { AgentMemoryConfig } from "shyftlabs-continuum-ts";

const myFilter = (facts: string[]): string[] => facts.filter((f) => !f.includes("credit card"));

const memoryConfig = new AgentMemoryConfig({ storeMemories: true, preStoreFilter: myFilter });
```

The full flow:

```
conversation → extractionPrompt extracts facts → preStoreFilter keeps or drops each fact
             → kept facts stored in mem0
```

> **TS difference:** in Python the filter runs after mem0 stores the facts and blocked facts are then
> deleted. `shyftlabs-continuum-ts/memory-mem0` puts the gate in front of mem0's writes, so a rejected fact is never
> written (no delete afterwards, no race with the vector store). A filter that throws rejects the batch
> (fails closed).

### Memory management

Get the memory client from the container:

```ts
import "shyftlabs-continuum-ts/memory-mem0"; // registers the "mem0" provider
import { getContainer } from "shyftlabs-continuum-ts";

const memoryClient = getContainer().memoryClient;
```

**View memories:**

```ts
import type { MemoryClient } from "shyftlabs-continuum-ts/memory";

declare const memoryClient: MemoryClient;

// get all memories for a user
const memories = await memoryClient.getAll({ userId: "user-123" });
for (const m of memories) console.log(m.memory, m.id);

// search by query
const found = await memoryClient.search("pet preferences", { userId: "user-123" });
console.log(found.results.length);
```

**Delete memories:**

```ts
import type { MemoryClient } from "shyftlabs-continuum-ts/memory";

declare const memoryClient: MemoryClient;

// delete a specific memory
await memoryClient.delete("abc-123");

// delete ALL memories for a user
await memoryClient.deleteAll({ userId: "user-123" });
```

> Consider exposing memory management to your frontend: let users view and delete what the AI remembers
> about them. This matters for privacy compliance (GDPR "right to be forgotten") and for user trust.

> **TS difference:** `memoryClient` is `null` when memory is disabled (`MEMORY_ENABLED=false`). Import
> `shyftlabs-continuum-ts/memory-mem0` (Node only) before first use, or build the client with
> `await MemoryClient.create()`, which loads it for you.

---

> **Further reading:** for more on the memory mechanism, see [`memory.md`](memory.md) and the Python
> repo's [memory issue analysis](https://github.com/shyftlabs/continuum/blob/main/docs/update-docs/memory-issue-analysis.md).
