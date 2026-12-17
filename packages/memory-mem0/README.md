# @shyftlabs/continuum-memory-mem0

The mem0 memory provider for Continuum, backed by the `mem0ai` npm package (`mem0ai/oss`, pinned to
3.3.1) over Qdrant or Milvus. Importing the package registers the `"mem0"` provider when `mem0ai` is
installed; `await MemoryClient.create()` imports it for you.

```sh
npm install @shyftlabs/continuum-memory @shyftlabs/continuum-memory-mem0 mem0ai@3.3.1 better-sqlite3
```

```ts
import "@shyftlabs/continuum-memory-mem0"; // registers the "mem0" provider
import { MemoryClient } from "@shyftlabs/continuum-memory";

const memory = new MemoryClient();
await memory.add("Prefers window seats", { userId: "user-123" });
console.log(await memory.getAll({ userId: "user-123" }));
```

The provider builds mem0's `Memory` with the `pre_store_filter` gate in front of its writes, so a
rejected fact is never written (no delete afterwards, no race with the vector store).

Notes:

- `toMem0TsConfig()` translates the `MemoryConfig.to_mem0_config()` dict into mem0ai's camelCase
  config. The `cohere` embedder is not in mem0ai and fails at init.
- The gate also guards the embedder, because mem0ai 3.x writes `add(infer=true)` facts in one batch
  without `createMemory`. The scope is async-context local (no lock).
- mem0ai has no per-call `prompt` for `add`/`update`; it is accepted and ignored.
- `update` merges the new metadata into the stored row.
- Node only: `mem0ai/oss` needs `better-sqlite3` and `node:fs`. Set `MEM0_TELEMETRY=false` to turn off
  mem0's telemetry.
- Every method returns a promise; there are no synchronous variants.
- Rows store `user_id`, `agent_id`, `run_id`, `data`, `hash`, `created_at` and `updated_at`: a
  vector-store wrapper maps mem0ai's `createdAt`/`updatedAt` to snake_case and back on read. mem0ai's
  `textLemmatized` stays in the payload.
- mem0ai 3.3.1 calls `QdrantClient.search()`, which `@qdrant/js-client-rest` removed in 1.19: install
  `@qdrant/js-client-rest@1.18.x` next to mem0ai, or every Qdrant search fails.

Docs: [memory.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/memory.md). Licensed under the Apache License, Version 2.0.
