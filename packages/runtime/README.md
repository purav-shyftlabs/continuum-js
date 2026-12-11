# @shyftlabs/continuum-runtime

Runtime infrastructure for Continuum (port of `continuum.core`): the dependency injection `Container`
(`getContainer()`, `resetContainer()`), the SDK lifecycle (`OrchestratorLifecycle`,
`initializeOrchestrator`, `shutdownOrchestrator`, `validateConfiguration`) and dependency health checks
(`HealthCheck`, `checkAllHealth()`). `@shyftlabs/continuum-runtime/core` exports exactly Python's
`continuum.core.__all__`.

```bash
npm install @shyftlabs/continuum-runtime
```

```ts
import { getContainer, getLifecycleManager } from "@shyftlabs/continuum-runtime";

const lifecycle = getLifecycleManager({ enableSignalHandlers: false });
const result = await lifecycle.initialize();
console.log(result.success, result.health?.status, getContainer().hasSessionClient());
await lifecycle.shutdown();
```

Importing the package registers the global container with `@shyftlabs/continuum-core`'s container locator, so
the agent, session, memory, llm and system-one packages use it.

Health probes load their clients as optional peers: `ioredis`, `@qdrant/js-client-rest`,
`@zilliz/milvus2-sdk-node` and `@temporalio/client`. The lifecycle's signal handlers use `process.on`
(Node, Bun) or `Deno.addSignalListener`.

Docs: [core.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/core.md). Licensed under the Apache License, Version 2.0.
