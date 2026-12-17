# @shyftlabs/continuum-memory

Long-term memory for Continuum agents: `MemoryConfig`, `MemoryClient` (scoping, the
`memory:<op>:<scope>` policy gate, provenance, hidden-character stripping) with the global-client
helpers, memory scopes and the scope registry, memory data models, the memory error hierarchy, the
`BaseMemoryProvider` contract and the provider registry. The mem0 provider ships in
`@shyftlabs/continuum-memory-mem0`; `await MemoryClient.create()` loads it when it is installed.

```bash
npm install @shyftlabs/continuum-memory @shyftlabs/continuum-memory-mem0 mem0ai@3.3.1 better-sqlite3
```

```ts
import { MemoryClient } from "@shyftlabs/continuum-memory";

const memory = await MemoryClient.create(); // loads @shyftlabs/continuum-memory-mem0 when installed
await memory.add([{ role: "user", content: "I have a beagle named Max." }], { userId: "user-123" });
const found = await memory.search("pets", { userId: "user-123" });
for (const m of found.results) console.log(m.memory, m.score);
```

Notes:

- Every client method returns a promise; there are no synchronous variants. The run's ambient
  policy follows every awaited call.
- Providers declare `supportsPreStoreFilter` to say whether they accept a pre-store filter.
- `MemoryNotFoundError` and `MemoryAccessDeniedError` are exported from this package.
- `MemoryConfig` uses snake_case fields and methods (`is_configured()`, `to_mem0_config()`);
  `to_mem0_config()` returns mem0's config dict.
- `IntelligentMemoryClient` takes `{ intelligenceConfig }` with the base options; its methods are
  camelCase (`searchEntities`, `getUserProfile`, `prune({ userId, threshold })`) and
  `IntelligenceConfig` uses snake_case fields. A profile list item that is an object or array is
  deduplicated by its JSON text, message `content` that is not a string is skipped when building the
  LLM text, and `_extractJson` parses with `JSON.parse`, so `NaN` and `Infinity` tokens are rejected.

Docs: [memory.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/memory.md). Licensed under the Apache License, Version 2.0.
