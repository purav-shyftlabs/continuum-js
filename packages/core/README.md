# @shyftlabs/continuum-core

Core primitives of [Continuum for TypeScript](https://github.com/shyftlabs/continuum-ts), the TypeScript
port of [Continuum for Python](https://github.com/shyftlabs/continuum) v2.1.0: settings (the same env
names and defaults as Python, validated with zod), logging with content redaction (`logContent`,
`logId`), the error hierarchy, async context (`AsyncLocalStorage`), background tasks, the container
locator, the security layer (`PolicyStore`, data labels, secrets guard), sanitisation and
secret-masking utilities, the DI protocols, and the Python-compatible helpers (`pyRepr`, `pyJsonDumps`,
`pyRound`, `fnmatch`, `isoformat`, ...) that keep the wire format identical to Python's.

```bash
npm install @shyftlabs/continuum-core
```

```ts
import { getLogger, logContent, PolicyStore, settings } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.my_app");
logger.info("model=%s prompt=%s", settings.defaultLlmModel, logContent("Hello"));

const policy = PolicyStore.defaultDeny();
console.log(String(settings), policy);
```

Platform-neutral: no Node-only API and no DOM, so it runs on Node 22+, Bun, Deno and edge runtimes.
Ships ESM and CommonJS. Most applications install the higher-level `@shyftlabs/continuum-*` packages, which
depend on this one.

Docs: [core.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/core.md) · [installation.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/installation.md). Licensed under the Apache License, Version 2.0.
