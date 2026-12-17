# Memory Module

Long-term semantic memory backed by **mem0** (fact extraction) +
**Qdrant or Milvus** (vector search; default is Milvus). Memories are stored across sessions and
retrieved automatically by `AgentRunner` before each LLM call.

This doc covers:
- `MemoryClient`: the public async API
- `MemoryConfig`: full configuration reference
- Memory **scopes** for multi-tenant isolation
- The richer `IntelligentMemoryClient` (importance scoring, decay,
  entity memory, user profiles)
- Provider system

Install:

```bash
pnpm add shyftlabs-continuum-ts
```

> **TS difference:** the mem0 provider is the npm `mem0ai` package (mem0's own
> TypeScript SDK), wrapped by `shyftlabs-continuum-ts/memory-mem0`. It is an optional peer:
> `shyftlabs-continuum-ts/memory` holds the client, config, scopes and types, and importing
> `shyftlabs-continuum-ts/memory-mem0` registers the `"mem0"` provider.
> `MemoryClient.create()` does that import for you. The Python config dict
> (`to_mem0_config()`) is kept byte-for-byte; `shyftlabs-continuum-ts/memory-mem0` converts it to
> mem0ai's camelCase options, and memories written by either SDK are readable by the other.

---

## 1 · Quick start

```ts
import { MemoryClient, MemoryConfig } from "shyftlabs-continuum-ts/memory";

// create() loads shyftlabs-continuum-ts/memory-mem0 (registers "mem0") before building the client.
const client = await MemoryClient.create({ config: new MemoryConfig() }); // uses env defaults

// Add memories from a conversation (mem0 extracts facts via LLM)
await client.add(
  [
    { role: "user", content: "I'm vegetarian" },
    { role: "assistant", content: "Got it, I'll suggest vegetarian options." },
  ],
  { userId: "user-123" },
);

// Retrieve relevant memories
const result = await client.search("dietary preferences", { userId: "user-123", limit: 5 });
for (const entry of result.results) {
  console.log(entry.memory); // string
}
```

In an agent:

```ts
import { AgentMemoryConfig, BaseAgent, MemoryScope } from "shyftlabs-continuum-ts/agent";

const agent = new BaseAgent({
  name: "assistant",
  instructions: "...",
  memoryConfig: new AgentMemoryConfig({
    searchMemories: true,
    storeMemories: true,
    searchScope: MemoryScope.USER,
    storeScope: MemoryScope.USER,
    searchLimit: 5,
  }),
});
```

When `runner.run(agent, input, { userId: "u1" })` executes, the runner queries
mem0 for `user_id="u1"`, injects the top-5 results into the system
prompt as a "User profile" message, then after the turn writes any new
facts back.

---

## 2 · `MemoryClient`

`import { MemoryClient } from "shyftlabs-continuum-ts/memory"`

```ts
import { MemoryClient } from "shyftlabs-continuum-ts/memory";

new MemoryClient({
  config: null,          // MemoryConfig; default new MemoryConfig()
  provider: null,        // BaseMemoryProvider; default from the registry (mem0)
  autoInitialize: true,
});
```

`new MemoryClient()` builds the provider from the registry, so
`shyftlabs-continuum-ts/memory-mem0` must have been imported first;
`await MemoryClient.create(options)` imports it for you.

### Properties

- `config: MemoryConfig`: current configuration
- `provider: BaseMemoryProvider | null`: concrete provider (defaults to mem0)
- `isEnabled: boolean`: `true` only if enabled in config and provider initialized

### Async methods

| Method | Returns | Notes |
|---|---|---|
| `add(messages, { userId, agentId, conversationId, metadata, customPrompt, infer })` | `MemoryAddResult` | Run mem0 fact extraction over `messages` (string, array of strings, or array of `{role, content}` objects) |
| `search(query, { userId, agentId, conversationId, limit, filters })` | `MemorySearchResult` | Semantic search; `limit` defaults to `MemoryConfig.search_limit` |
| `get(memoryId)` | `MemoryEntry \| null` | |
| `getAll({ userId, agentId, conversationId, limit })` | `MemoryEntry[]` | |
| `delete(memoryId)` | `boolean` | |
| `deleteAll({ userId, agentId, conversationId })` | `boolean` | Wipes a scope |
| `update(memoryId, data, { customPrompt, metadata })` | `MemoryEntry` | Replace memory text |
| `history(memoryId)` | `Record<string, unknown>[]` | All versions of a memory |
| `reset()` | `boolean` | **DESTRUCTIVE**: wipes the entire store |
| `close()` | `void` | Release vector store client |

The scope identifier for one conversation is `conversationId` (Python
`conversation_id`), stored by mem0 as its `run_id`.

> **TS difference:** there are no `*_sync` counterparts (`add_sync`,
> `search_sync`, …). Every method returns a Promise; `await` it.

`update` with `metadata` replaces the row's metadata (mem0 keeps `user_id`,
`agent_id`, `run_id`, `actor_id` and `role`), as in Python. `history` rows have
Python mem0's keys (`old_memory`, `new_memory`, `event`, boolean `is_deleted`,
`actor_id`, `role`), oldest first, and each `add` result item carries `event`.

> **TS difference:** `update` without `metadata` keeps the row's metadata.
> Python mem0 rebuilds the payload even then and drops it (including
> provenance labels), which Python's own client docs say it should not do.

### Context manager

```ts
import { MemoryClient } from "shyftlabs-continuum-ts/memory";

{
  await using client = await MemoryClient.create();
  await client.add("Note about user", { userId: "u1" });
} // client.close() runs here
```

> **TS difference:** `async with MemoryClient() as client` becomes
> `await using` (TypeScript 5.2+, explicit resource management), backed by
> `Symbol.asyncDispose`. Without `using`, call `await client.close()` in a
> `finally`.

### Global helpers

```ts
import {
  getGlobalMemoryClient,
  initializeGlobalMemory,
  resetGlobalMemory,
} from "shyftlabs-continuum-ts/memory";

initializeGlobalMemory();                 // uses env defaults; returns boolean
const client = getGlobalMemoryClient();   // auto-inits on first call
resetGlobalMemory();                      // for tests
```

---

## 3 · `MemoryConfig`

`import { MemoryConfig } from "shyftlabs-continuum-ts/memory"`

A class whose fields default from `settings`. The field names are the Python
ones (snake_case), because the config is serialised to mem0's config dict and
compared across SDKs.

| Field | Type | Default | Description |
|---|---|---|---|
| `provider` | `string` | `"mem0"` | Currently `mem0` is the only built-in provider |
| `enabled` | `boolean` | `settings.memoryEnabled` | Master switch |
| `vector_store_provider` | `"qdrant" \| "milvus"` | `"milvus"` | Vector store backend |
| `qdrant_host` | `string` | `settings.qdrantHost` | Used when `vector_store_provider="qdrant"` |
| `qdrant_port` | `number` | `settings.qdrantPort` | |
| `qdrant_api_key` | `string \| null` | `settings.qdrantApiKey` | For Qdrant Cloud |
| `qdrant_collection` | `string` | `settings.qdrantCollection` | Default `"orchestrator_memories"` |
| `milvus_host` | `string` | `settings.milvusHost` | Used when `vector_store_provider="milvus"` |
| `milvus_port` | `number` | `settings.milvusPort` | Default `19530` |
| `milvus_token` | `string \| null` | `settings.milvusToken` | For Zilliz Cloud |
| `milvus_collection` | `string` | `settings.milvusCollection` | Default `"orchestrator_memories"` |
| `memory_llm_model` | `string` | `settings.memoryLlmModel` | LLM that does fact extraction |
| `memory_llm_temperature` | `number` | `settings.memoryLlmTemperature` | |
| `embedder_provider` | `string` | `settings.embedderProvider` | `openai`, `azure_openai`, `huggingface`, `ollama`, `gemini`, `vertexai`, `cohere` |
| `embedder_model` | `string` | `settings.embedderModel` | e.g. `text-embedding-3-small` |
| `embedding_dims` | `number` | `settings.embeddingDims` | Must match the embedder output |
| `embedder_api_key` | `string \| null` | `settings.embedderApiKey` | Override env-supplied key |
| `embedder_api_base` | `string \| null` | `settings.embedderApiBase` | Self-hosted / Azure |
| `history_db_path` | `string` | `settings.memoryHistoryDbPath` | SQLite history file |
| `memory_isolation` | `"shared" \| "user" \| "agent" \| "conversation"` | `settings.memoryIsolation` | Default scope |
| `search_limit` | `number` | `settings.memorySearchLimit` | Default top-K |
| `reranker_enabled` | `boolean` | `false` | Enable mem0 reranker |
| `custom_config` | `Record<string, unknown>` | `{}` | Advanced mem0 overrides |

```ts
import { MemoryConfig } from "shyftlabs-continuum-ts/memory";

const config = new MemoryConfig({ vector_store_provider: "qdrant", search_limit: 10 });
config.is_configured();
```

### Methods

- `is_configured(): boolean`: sanity check
- `to_mem0_config()`: produces the dict mem0's `Memory.from_config(...)` expects (Python shape)

---

## 4 · Scopes (multi-tenant isolation)

There are **two distinct things called `MemoryScope`**: pay attention to the
package you import from.

### 4.1 The enum used by agents

`import { MemoryScope } from "shyftlabs-continuum-ts/agent"` (re-exported by `shyftlabs-continuum-ts` as `AgentMemoryScope`)

```ts nocheck
const MemoryScope = {
  SHARED: "shared",
  USER: "user",
  AGENT: "agent",
  CONVERSATION: "conversation",
} as const;
```

This is what you pass to `new AgentMemoryConfig({ searchScope: MemoryScope.USER })`.

| Scope | Visibility |
|---|---|
| `SHARED` | All agents and users: global knowledge base |
| `USER` | One user across all agents: default |
| `AGENT` | One agent across all users |
| `CONVERSATION` | Single conversation only: ephemeral |

### 4.2 The class used at the memory layer

`import { MemoryIsolationLevel, MemoryScope } from "shyftlabs-continuum-ts/memory"`

The memory package's `MemoryScope` is a **class** carrying real
identifiers, not an enum.

```ts nocheck
class MemoryScope {
  userId: string | null;
  agentId: string | null;
  conversationId: string | null;
  customIdentifiers: Record<string, string>;
}
```

Factories:

```ts
import { MemoryScope } from "shyftlabs-continuum-ts/memory";

MemoryScope.shared();                     // agent_id = "shared"
MemoryScope.user("user-123");
MemoryScope.agent("billing-agent");
MemoryScope.conversation("conv_abc123");
MemoryScope.fromIsolationMode("user", { userId: "u1" });
MemoryScope.fromIdentifiers({ userId: "u1", agentId: "billing" });
```

Conversions:

- `toIdentifiers(): Record<string, string>`: only non-null values
- `toDict()`
- `toMetadata()`: keys prefixed with `_`
- `validateForMode(mode): [boolean, string | null]`: does this scope satisfy the required identifier for a given isolation mode?
- `isEmpty(): boolean`
- `getPrimaryIdentifier(mode): Record<string, string>`

The identifier keys (`user_id`, `agent_id`, `conversation_id`) stay snake_case:
they are what mem0 stores.

`MemoryIsolationLevel` is the underlying enum: `SHARED`, `USER`,
`AGENT`, `CONVERSATION` (string-valued).

### Custom scope registry

```ts
import { registerScope } from "shyftlabs-continuum-ts/memory";

registerScope("organization", {
  requiredField: "org_id",
  description: "Organization-scoped memories",
  defaultIdentifier: { org_id: "default" },
});
```

`getScopeDefinition(name)`, `listScopes()` and `isScopeRegistered(name)` read the registry.

---

## 5 · Types

`import { MemoryAddResult, MemoryEntry, MemoryFilter, MemoryMetadata, MemorySearchResult } from "shyftlabs-continuum-ts/memory"`

### `MemoryEntry`
- `id: string`
- `memory: string`: the actual fact text
- `hash: string | null`
- `userId`, `agentId`, `conversationId`: scope identifiers
- `metadata: Record<string, unknown>`
- `createdAt`, `updatedAt: Date | string | null`
- `score: number | null`: only populated by `search()`

### `MemorySearchResult`
- `results: MemoryEntry[]`
- `query: string`
- `limit: number`
- `totalResults: number | null`
- `getMemoryStrings(): string[]`
- `getTopK(k): MemoryEntry[]`

### `MemoryAddResult`
- `message: string`
- `results`: extracted memories, mem0-shaped
- `relations`: graph edges between memories

### `MemoryMetadata`
Free-form structured metadata: `category`, `tags`, `source`,
`confidence`, `createdAt`, `updatedAt`, `custom`.

### `MemoryFilter`
For `search(query, { filters })`: `userId`, `agentId`, `conversationId`, `category`,
`tags`, `metadata`. Use `toMem0Filter()` to translate.

---

## 6 · Intelligent memory layer

`import { IntelligenceConfig, IntelligentMemoryClient } from "shyftlabs-continuum-ts/memory"`

Adds four behaviours on top of mem0:

1. **Importance scoring**: every memory gets an LLM-assigned 0-1 score at write time.
2. **Time decay**: search re-ranks blending semantic similarity, importance, and recency.
3. **Entity memory**: extracts named entities (people, orgs, products) and stores them as tagged memories you can query separately.
4. **User profiles**: maintains a structured profile of each user
   (preferences, employer, expertise, topics) across sessions.

### Config

```ts
import { IntelligenceConfig } from "shyftlabs-continuum-ts/memory";

new IntelligenceConfig({
  enable_entity_memory: true,
  enable_user_profiles: true,
  enable_scoring: true,
  enable_decay: true,
  semantic_weight: 0.6,
  importance_weight: 0.3,
  decay_weight: 0.1,
  intelligence_model: null,       // defaults to DEFAULT_LLM_MODEL
  prune_threshold: 0.15,
  importance_max_tokens: null,    // max_tokens per LLM call; null = DEFAULT_LLM_MAX_TOKENS
  entity_max_tokens: null,
  profile_max_tokens: null,
});
```

The three `*_max_tokens` settings cap the scoring, entity-extraction and
profile calls. On a reasoning model the hidden reasoning is counted
against the cap, so a small one returns an empty or cut reply. Measured
on `gemini-2.5-flash`, a cap of 1000 kept 1 of 29 entities.

An importance score is stored only when the reply names exactly one
label: `trivial`, `low`, `medium`, `high` or `critical`. If the call
fails, or the reply names no label or several, the memory is stored
without `importance` and a `WARNING` is logged. Search re-ranking and
`prune()` treat a missing score as 0.5.

### Extra methods (over `MemoryClient`)

- `await client.searchEntities(query, { userId, limit: 5 })`: entity-only search; `userId` is **required**
- `await client.getUserProfile(userId)`: structured profile object (or `null`)
- `await client.prune({ userId, threshold })`: resolves to the number deleted; deletes memories below the `importance + decay` threshold; `userId` is **required**

### Use it

```ts
import { IntelligenceConfig, IntelligentMemoryClient, MemoryConfig } from "shyftlabs-continuum-ts/memory";

const client = await IntelligentMemoryClient.create({
  config: new MemoryConfig(),
  intelligenceConfig: new IntelligenceConfig(),
});
```

You can wire it into the container in place of the default `MemoryClient`:

```ts
import { IntelligentMemoryClient } from "shyftlabs-continuum-ts/memory";
import { getContainer } from "shyftlabs-continuum-ts/runtime";

getContainer().setMemoryClient(await IntelligentMemoryClient.create());
```

---

## 7 · Provider system

`import { BaseMemoryProvider, createProvider, getProviderClass, listProviders, registerProvider } from "shyftlabs-continuum-ts/memory"`

```ts
import "shyftlabs-continuum-ts/memory-mem0";
import { createProvider, listProviders, MemoryConfig } from "shyftlabs-continuum-ts/memory";

console.log(listProviders()); // ["mem0"] once shyftlabs-continuum-ts/memory-mem0 is loaded and mem0ai is installed
const provider = createProvider("mem0", new MemoryConfig());
```

Register custom providers (e.g., Pinecone, in-memory test stub) by
subclassing `BaseMemoryProvider`, implementing its abstract async methods
(`add`, `search`, `get`, `getAll`, `delete`, `deleteAll`, `update`, `history`,
`reset`, `close`, plus the `providerName` and `isInitialized` getters), then:

```ts
import {
  type BaseMemoryProvider,
  MemoryClient,
  MemoryConfig,
  type MemoryProviderClass,
  registerProvider,
} from "shyftlabs-continuum-ts/memory";

declare const MyProvider: MemoryProviderClass; // class MyProvider extends BaseMemoryProvider { ... }

registerProvider("my", MyProvider);
const client = new MemoryClient({ config: new MemoryConfig({ provider: "my" }) });
```

> **TS difference:** Python's mem0 provider runs sync mem0 calls through
> `asyncio.to_thread()` and providers implement async *and* sync methods. In
> TS, mem0ai is natively async and providers implement only the async methods.

---

## 8 · Exceptions

`import { MemoryAddError, MemoryConfigurationError, MemoryConnectionError, MemoryDeleteError, MemoryError, MemoryIdentifierError, MemoryNotEnabledError, MemorySearchError, MemoryUpdateError } from "shyftlabs-continuum-ts/memory"`

All inherit from `OrchestratorError`. The most common one you'll see in
local development is `MemoryConfigurationError: Failed to initialize
mem0: Missing credentials`: that's the OpenAI embedder demanding
`OPENAI_API_KEY`.

> **TS difference:** `ContinuumMemoryError` is also exported, as an alias of
> `MemoryError` (TS only), for code that wants a name no reader confuses with
> Python's built-in `MemoryError`.

---

## 9 · Common patterns

### Disable long-term memory entirely

For a fully offline test or a non-AI use case:

```bash
# .env
MEMORY_ENABLED=false
```

```ts
import { AgentRunner } from "shyftlabs-continuum-ts/agent";
import { Container, ContainerConfig } from "shyftlabs-continuum-ts/runtime";

const container = new Container(new ContainerConfig({ enableMemory: false }));
const runner = new AgentRunner({ container });
```

### Cross-agent shared knowledge

```ts
import { AgentMemoryConfig, BaseAgent, MemoryScope } from "shyftlabs-continuum-ts/agent";

const sharedAgent = new BaseAgent({
  name: "globals",
  instructions: "...",
  memoryConfig: new AgentMemoryConfig({
    searchScope: MemoryScope.SHARED,
    storeScope: MemoryScope.SHARED,
  }),
});
```

### PII-aware storage

```ts
import { AgentMemoryConfig, BaseAgent } from "shyftlabs-continuum-ts/agent";

const redactPii = (facts: string[]): string[] =>
  facts.map((f) => f.replace(/\d{3}-\d{2}-\d{4}/g, "[SSN]"));

const agent = new BaseAgent({
  name: "assistant",
  memoryConfig: new AgentMemoryConfig({
    storeMemories: true,
    preStoreFilter: redactPii,
    onStored: (items) => console.info("stored %d", items.length),
  }),
});
```

`preStoreFilter` gates the extracted facts before they are written and fails
closed: a filter that throws rejects them.

---

## 10 · Gotchas

- **`OPENAI_API_KEY` is required by default** when memory is enabled,
  because mem0's default embedder *and* fact-extraction LLM are OpenAI.
  Either provide a key; or switch `EMBEDDER_PROVIDER` (e.g. `ollama` keyless,
  or `huggingface`) for embeddings and route the fact-extraction LLM through
  the Smart Gateway (a bare non-OpenAI `MEMORY_LLM_MODEL` is fragile, since
  mem0's fact-extraction call (`json_schema` + forced `tool_choice` +
  `temperature` + `top_p`) is reliably accepted only by OpenAI-family models);
  or set `MEMORY_ENABLED=false`.
- **`embedding_dims` must match the embedder's output**. `text-embedding-3-small` → 1536; `text-embedding-3-large` → 3072.
  Mismatch → Qdrant insert errors.
- **Two `MemoryScope` types** exist with the same name (the agent enum
  in `shyftlabs-continuum-ts/agent` vs the memory class in `shyftlabs-continuum-ts/memory`). Make sure
  your import matches the expected type at the call site.
- **Wiping memory**: `client.reset()` is destructive: there is no
  per-collection reset, it nukes everything. For per-user wipes use
  `deleteAll({ userId })`.
- **`add()` does fact extraction** by calling the configured LLM:
  expect a noticeable latency hit on chatty agents. Set `infer: false` to
  store raw text without extraction.
- **No provider, no memory.** `new MemoryClient()` without
  `shyftlabs-continuum-ts/memory-mem0` loaded logs "No memory providers available" and
  stays disabled (`isEnabled` is `false`). Use `await MemoryClient.create()` or
  `import "shyftlabs-continuum-ts/memory-mem0"` at startup, and install `mem0ai`.
