# @shyftlabs/continuum-connectors

Connectors for Continuum: one interface (`isEnabled`, `isConfigured()`, `mode`, `connect()`,
`aping()`, `describe()`) and a registry (`registerConnector`, `getConnector`, `listConnectors`,
`allConnectors`, `registerDefaultConnectors`, `healthCheckAll`). The built-in connectors are in
subpaths.

```bash
npm install @shyftlabs/continuum-connectors ioredis
```

```ts
import { healthCheckAll, registerDefaultConnectors } from "@shyftlabs/continuum-connectors";

registerDefaultConnectors();
console.log(await healthCheckAll()); // one entry per connector, secrets masked
```

| Subpath | Class | Optional peer |
|---|---|---|
| `@shyftlabs/continuum-connectors/redis` | `RedisConnector` | `ioredis` |
| `@shyftlabs/continuum-connectors/vector-store` | `VectorStoreConnector` | `@zilliz/milvus2-sdk-node` or `@qdrant/js-client-rest` |
| `@shyftlabs/continuum-connectors/temporal` | `TemporalConnector` | `@temporalio/client` |
| `@shyftlabs/continuum-connectors/langfuse` | `LangfuseConnector` | `langfuse` (v3) |

Each peer is loaded only when a connector connects, so mode, describe and config work without it.
`describe()` and the `healthCheckAll()` report use snake_case keys in a fixed order, with secrets
masked. `VectorStoreConnector.toMem0Block()` returns the mem0 config block with snake_case keys;
`toMem0JsBlock()` returns it in camelCase for the `mem0ai` npm package.

Notes:

- Redis: one ioredis client (`lazyConnect`, `connectTimeout`/`commandTimeout` 5000 ms).
  `redis_max_connections` is ignored and `pool` returns the client. TLS becomes an ioredis `tls`
  object; only `SESSION_REDIS_SSL_CERT_REQS=none` turns certificate checks off. `buildClient()` is
  synchronous and needs the `ioredis` import to have finished, so call `await connect()` first when
  unsure.
- Langfuse: `aping()` calls `GET {host}/api/public/projects` with Basic auth (true on a 2xx response
  that lists at least one project).
- Temporal: payloads use the default JSON payload converter.
- `@zilliz/milvus2-sdk-node` is declared only in `peerDependenciesMeta`. Its dependencies need
  Node 25 or later, so pnpm would otherwise auto-install it and fail on Node 22/24.

Docs: [connectors.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/connectors.md). Licensed under the Apache License, Version 2.0.
