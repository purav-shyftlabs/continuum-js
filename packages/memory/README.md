# @shyftlabs/continuum-memory

Long-term memory for Continuum agents (port of `continuum.memory`): `MemoryConfig`, `MemoryClient`
(scoping, the `memory:<op>:<scope>` policy gate, provenance, hidden-character stripping) with the
global-client helpers, memory scopes and the scope registry, memory data models, the memory error
hierarchy, the `BaseMemoryProvider` contract and the provider registry. The mem0 provider ships in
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


Differences from Python:

- The `*_sync` methods do not exist (JavaScript cannot block on a promise); await the async ones.
  The run's ambient policy follows every awaited call, so no context copy is needed.
- Providers declare `supportsPreStoreFilter` instead of being inspected.
- `MemoryNotFoundError` is defined (Python's `mark_reviewed` imports it but never defines it).
- `MemoryAccessDeniedError` is exported from this package (Python defines it in the agent package).
- `MemoryConfig` keeps Python's snake_case fields and methods (`is_configured()`,
  `to_mem0_config()`), and `to_mem0_config()` returns the Python-shaped mem0 dict.
- `IntelligentMemoryClient` takes `{ intelligenceConfig }` with the base options; its methods are
  camelCase (`searchEntities`, `getUserProfile`, `prune({ userId, threshold })`) and
  `IntelligenceConfig` keeps Python's snake_case fields. A profile list item that is a dict or list
  is deduplicated by its JSON text (Python raises TypeError on it), message `content` that is not a
  string is skipped when building the LLM text (Python raises TypeError), and `_extractJson` parses
  with `JSON.parse`, so the `NaN`/`Infinity` tokens Python's `json.loads` accepts are rejected.


Docs: [memory.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/memory.md). Licensed under the Apache License, Version 2.0.
