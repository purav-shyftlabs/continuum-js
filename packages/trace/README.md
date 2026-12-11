# @shyftlabs/continuum-trace

Decision trace for Continuum agents (port of `continuum.agent.trace`): `DecisionStep` /
`DecisionTrace` (JSON schema v2, byte-compatible with Python), `TraceRecorder`, the `TraceStore`
backends (`NullTraceStore`, `InMemoryTraceStore`, `RedisTraceStore`), `applyOverride` (fork edits),
`diffTraces` and the `DECISION_TRACE_*` config helpers. Subpaths: `@shyftlabs/continuum-trace/recorder`,
`/store`, `/config`.

```bash
npm install @shyftlabs/continuum-trace ioredis
```

```ts
import { diffTraces, getTraceStore } from "@shyftlabs/continuum-trace";

const store = getTraceStore(); // DECISION_TRACE_* settings pick the backend
const [a, b] = await Promise.all([store.get("run-1"), store.get("run-2")]);
if (a && b) console.log(diffTraces(a, b));
```


Edge-safe except `RedisTraceStore` without a `client`, which loads the optional peer `ioredis`. Pass
any client with `setex` / `get` / `del` (Upstash with `automaticDeserialization: false`,
`ioredis-mock`) to use it anywhere.

Differences from Python: timestamps are `PyDateTime` values (Python-written ones re-emit byte for
byte); when `ioredis` is missing, `getTraceStore()` still returns a `RedisTraceStore` whose calls log
the failure (the import is asynchronous) instead of falling back to `NullTraceStore`.


Docs: [agent.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/agent.md). Licensed under the Apache License, Version 2.0.
