# SPIKE-mem0: mem0ai (TS) for `@shyftlabs/continuum-memory-mem0` (05-WP4)

Date: 2026-12-10. Question (spec 05 §6, 05-WP4): can the pre-write `pre_store_filter` gate and the
`Mem0Provider` be ported onto the npm `mem0ai` OSS `Memory`, and what does that package look like?

**Verdict: go, with a two-part seam.** Pin `mem0ai@3.3.1` (published 2026-09-25, the latest; nothing newer
is under two weeks old). `supportsPreStoreFilter = true`. Milvus is built into mem0-TS, so no adapter is
needed. The `infer=true` path does not go through `createMemory` in mem0-TS 3.x, so the gate also guards the
embedder (details below).

Evidence: the 3.3.1 tarball (`dist/oss/index.mjs`, `index.d.ts`) read, plus a probe run against the real
package in a scratch dir (`mem0ai@3.3.1` + `better-sqlite3@12.11.1`, `MEM0_TELEMETRY=false`), with a fake
embedder and LLM and the built-in `memory` vector store (`dbPath: ":memory:"`, `disableHistory: true`).
The same checks now live in `packages/memory-mem0/test/unit/embedder-gate.test.ts` and
`filtered-memory.test.ts`; the real-Memory cases skip where `better-sqlite3`'s native addon cannot load
(Bun, Deno), and run on Node 22 and 24.

## (a) Write funnel: method names and arity

| Python (mem0 1.x) | mem0-TS 3.3.1 | `Function.length` | Called by |
|---|---|---|---|
| `_create_memory(data, existing_embeddings, metadata=None)` | `createMemory(data, existingEmbeddings, metadata)` | 3 | `add(..., {infer: false})` only |
| `_update_memory(memory_id, data, existing_embeddings, metadata=None)` | `updateMemory(memoryId, data, existingEmbeddings, metadata = {})` | 3 | `update()` only |
| (ADD branch calls `_create_memory`) | `addToVectorStore(messages, metadata, filters, infer)` | 4 | `add()` |

Both are TS-`private` (not `#private`), so a JS subclass override works. Parameter names survive in the
shipped bundle (not minified), so `assertMem0SeamIntact` reads them from `Function.prototype.toString` and
checks names, like Python's `inspect.signature` check: `createMemory` must take `data`, `updateMemory` must
take `memoryId` and `data`.

**Difference from Python:** mem0-TS 3.x rewrote `add(infer=true)` as an additive batch. After LLM
extraction, `addToVectorStore` embeds every fact with `embedder.embedBatch(texts, "add")` (falling back to
`embedder.embed(text, "add")` per text when the batch throws), then writes all rows with one
`vectorStore.insert(...)`, then history rows, then entity links. It never calls `createMemory`, and it
never updates an existing row. Gating only `createMemory` would leave the default path ungated.

**Decision:** the gate has two parts.
1. `createMemory` / `updateMemory` overrides (Python's seam): a rejected fact returns `null`, nothing is written.
2. The `embedder` field of the gated instance is wrapped (an accessor, so `reset()`'s reassignment is wrapped
   too). While a filter is active on that instance, an `"add"` embedding of a rejected text throws. mem0 then
   falls back to per-text embedding; the rejected text has no embedding, so mem0 skips its record: no vector
   row, no history row, no entity link. mem0 prints `Failed to embed memory text: Error: pre_store_filter
   suppressed a fact` (no fact text).
   - Decisions are memoised per text within one write scope, so a fact is offered to the filter once and
     listed once in `suppressed`.
   - Entity texts extracted from *allowed* facts are also embedded with `"add"`, so the filter is asked about
     them too; a rejected entity is not linked (and appears in `suppressed`). That errs on the closed side.

Not covered, same as Python's documented limits: a future mem0 write path that bypasses both seams. The
SessionClient delete-after-write fallback (05-WP7) stays for that case. mem0-TS also saves the raw
conversation messages to its history store (`db.saveMessages`); `disableHistory: true` avoids that.

## (b) Does AsyncLocalStorage survive mem0-TS internals?

**Yes.** mem0-TS is plain `async`/`await` (no worker threads, no thread pool; `better-sqlite3` is
synchronous). The probe ran `add` inside `als.run("scope-A", ...)` and `als.run("scope-B", ...)`; every
embedder call inside mem0 (`embed(…, "add")` from `createMemory`, `embed(…, "search")` and two
`embedBatch(…, "add")` in the infer path) saw its own scope. So the gate state is a `ContextVar` (core's
ALS shim) holding `{memory, filter, suppressed}`; no instance attribute and no lock. Two concurrent writes
on one `Memory` each see only their own filter. The scope is keyed by the memory instance, so a scope opened
for one `Memory` never gates another.

## (c) Provider support matrix (what `MemoryConfig.to_mem0_config()` can emit)

| Block | Python values | mem0-TS 3.3.1 factory | Result |
|---|---|---|---|
| llm | `openai`, `gemini`, `anthropic` | all present | supported |
| embedder | `openai`, `azure_openai`, `huggingface`, `ollama`, `gemini`, `vertexai` | all present | supported |
| embedder | `cohere` | absent | `MemoryConfigurationError("Unsupported embedder provider in the TypeScript mem0 provider: cohere", config_key="embedder_provider")` |
| vector_store | `qdrant`, `milvus` | both present (`@qdrant/js-client-rest`, `@zilliz/milvus2-sdk-node` peers) | supported |
| reranker | `cohere` | present (`cohere-ai` peer) | supported |

`toMem0TsConfig(pyShape)` maps keys: snake_case to camelCase at the top level and inside each provider
`config` (`api_key`→`apiKey`, `embedding_dims`→`embeddingDims`, `collection_name`→`collectionName`,
`embedding_model_dims`→`embeddingModelDims`, `history_db_path`→`historyDbPath`, `vector_store`→`vectorStore`),
plus these renames: `openai_base_url`→`baseURL`, `ollama_base_url`→`url`, `project_id`→`googleProjectId`,
`azure_kwargs: {azure_endpoint, api_version}`→`modelProperties: {endpoint, apiVersion}`. The vector-store
`dimension` is set from `embedding_model_dims`.

Not supported by mem0-TS 3.3.1 at the call level: a per-call `prompt` on `add()` and `update()` (mem0-TS only
has `customInstructions` in the config). The provider still passes `prompt` (same call shape as Python);
mem0-TS ignores it.

`mem0ai/oss` imports `better-sqlite3`, `fs` and `crypto` at the top level, so it runs on Node (and Deno with
npm support), not on Bun or edge runtimes. `@shyftlabs/continuum-memory-mem0` loads it with `createRequire`, so the
package still imports without it (`MEM0_AVAILABLE = false`, the provider is not registered).

## (d) Milvus

mem0-TS ships its own Milvus store (`Milvus`, exported), so no custom `VectorStore` adapter is needed. Its
`list()` queries without a consistency level, which is the bug Python's `_patch_milvus_strong_consistency`
fixes. The provider replaces `list` on the instance's store (as Python does) with one that passes
`consistency_level: "Strong"` and returns mem0-TS's `[rows, count]` shape. `_flush_milvus` becomes
`client.flush({collection_names: [collectionName]})`. Both swallow errors at debug, like Python.

## (e) Result key casing

`get`/`getAll`/`search` rows: `id`, `memory`, `hash`, `metadata`, `score` plus **snake_case**
`user_id`/`agent_id`/`run_id` and **camelCase** `createdAt`/`updatedAt`. `MemoryEntry.fromMem0Result`
(05-WP2) already accepts both. `add` returns `{results: [{id, memory, metadata: {event: "ADD"}}]}`;
`update`/`delete`/`deleteAll` return `{message}` (like Python mem0); `history` returns an array.

API shape changes the provider absorbs: `add(messages, {userId, agentId, runId, metadata, infer})`,
`deleteAll({userId, agentId, runId})`, but `search(query, {topK, filters: {user_id, …}})` and
`getAll({topK, filters: {user_id, …}})` (top-level ids are rejected there). `update(id, {text, metadata})`;
mem0-TS **merges** `metadata` into the row, where Python mem0 1.x replaced the payload (a key cannot be
removed through `update`).

Other finding: `Memory.fromConfig()` ends `return new _Memory(config)`, not `new this(...)`, so a subclass
built through it **loses the gate**. The provider constructs `new GatedMemory(config)` (the constructor
validates the same schema through `ConfigManager.mergeConfig`). A test pins this.

mem0-TS sends PostHog telemetry unless `MEM0_TELEMETRY=false` (read once at import).
