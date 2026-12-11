# @shyftlabs/continuum-memory-mem0

The mem0 memory provider for Continuum (port of `continuum.memory.providers.mem0` and
`filtered_memory`), backed by the `mem0ai` npm package (`mem0ai/oss`, pinned to 3.3.1) over Qdrant or
Milvus. Importing the package registers the `"mem0"` provider when `mem0ai` is installed;
`await MemoryClient.create()` imports it for you.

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

Differences from Python (see `plan/spikes/SPIKE-mem0.md`):

- `toMem0TsConfig()` translates `MemoryConfig.to_mem0_config()` (Python shape) into mem0ai's camelCase
  config. The `cohere` embedder is not in mem0ai and fails at init.
- The gate also guards the embedder, because mem0ai 3.x writes `add(infer=true)` facts in one batch
  without `createMemory`. The scope is async-context local (no lock).
- mem0ai has no per-call `prompt` for `add`/`update`; it is passed and ignored.
- mem0ai merges `update` metadata into the row; Python mem0 replaced it.
- Node only: `mem0ai/oss` needs `better-sqlite3` and `node:fs`. Set `MEM0_TELEMETRY=false` to turn off
  mem0's telemetry.
- The `*_sync` methods do not exist; await the async ones.
- Python and TS can share one Qdrant collection (checked in every isolation mode by
  `test/integration/cross-runtime.test.ts`): both read and scope each other's rows (`user_id`,
  `agent_id`, `run_id`, `data`, `hash`, `created_at`). mem0ai spells timestamps `createdAt`/`updatedAt`;
  a vector-store wrapper stores Python's `created_at`/`updated_at` and maps them back on read. mem0ai's
  `textLemmatized` stays in the payload and shows up in Python's `metadata`. Do not share the SQLite
  history file.
- mem0ai 3.3.1 calls `QdrantClient.search()`, which `@qdrant/js-client-rest` removed in 1.19: install
  `@qdrant/js-client-rest@1.18.x` next to mem0ai, or every Qdrant search fails.


Docs: [memory.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/memory.md). Licensed under the Apache License, Version 2.0.
