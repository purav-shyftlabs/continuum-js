# @shyftlabs/continuum-connectors

Connectors for Continuum (port of `continuum.connectors`): one interface (`isEnabled`,
`isConfigured()`, `mode`, `connect()`, `aping()`, `describe()`) and a registry (`registerConnector`,
`getConnector`, `listConnectors`, `allConnectors`, `registerDefaultConnectors`, `healthCheckAll`).
The built-in connectors are in subpaths:

```bash
npm install @shyftlabs/continuum-connectors ioredis
```

```ts
import { healthCheckAll, registerDefaultConnectors } from "@shyftlabs/continuum-connectors";

registerDefaultConnectors();
console.log(await healthCheckAll()); // same keys and order as Python, secrets masked
```


| Subpath | Class | Optional peer |
|---|---|---|
| `@shyftlabs/continuum-connectors/redis` | `RedisConnector` | `ioredis` |
| `@shyftlabs/continuum-connectors/vector-store` | `VectorStoreConnector` | `@zilliz/milvus2-sdk-node` or `@qdrant/js-client-rest` |
| `@shyftlabs/continuum-connectors/temporal` | `TemporalConnector` | `@temporalio/client` |
| `@shyftlabs/continuum-connectors/langfuse` | `LangfuseConnector` | `langfuse` (v3) |

Each peer is loaded only when a connector connects, so mode, describe and config work without it.
`describe()` and the `healthCheckAll()` report keep Python's keys and key order, with secrets
masked. `VectorStoreConnector.toMem0Block()` returns the same block as Python (snake_case);
`toMem0JsBlock()` returns it in camelCase for the `mem0ai` npm package.

Differences from Python:

- Redis: redis-py's `BlockingConnectionPool` becomes one ioredis client (`lazyConnect`,
  `connectTimeout`/`commandTimeout` 5000 ms). `redis_max_connections` is ignored and `pool` returns
  the client. TLS becomes an ioredis `tls` object. Only `SESSION_REDIS_SSL_CERT_REQS=none` turns
  certificate checks off: in Python, `optional` also checks the certificate on a client connection.
  `buildClient()` is synchronous and needs the `ioredis` import to have finished, so call
  `await connect()` first when unsure.
- Langfuse: `aping()` calls `GET {host}/api/public/projects` with Basic auth (true on a 2xx response
  that lists at least one project) instead of building an SDK client.
- Temporal: the default TS JSON payload converter replaces Python's pydantic data converter.
- `@zilliz/milvus2-sdk-node` is declared only in `peerDependenciesMeta`. Its dependencies need
  Node 25 or later, so pnpm would otherwise auto-install it and fail on Node 22/24.


Docs: [connectors.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/connectors.md). Licensed under the Apache License, Version 2.0.
