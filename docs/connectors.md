# Connectors Module

A uniform, pluggable layer for connecting to external services: Redis, the
vector store (Milvus/Qdrant), Temporal, and Langfuse. Every connector exposes
the **same interface** (enabled / configured / mode / connect / aping /
describe) and registers in a shared registry, so connections are configured and
probed consistently (via API keys, local Docker, or custom hosts) and a new
service is one file plus one registration line.

Most application code never touches connectors directly: the session, memory,
temporal, and observability layers consume them internally. You reach for this
package to **inspect** how each service is configured, **probe** liveness, or
**add** a new service.

Install:

```bash
pnpm add shyftlabs-continuum-ts
# plus the client of each service you probe (all optional peers):
pnpm add ioredis @zilliz/milvus2-sdk-node @qdrant/js-client-rest @temporalio/client langfuse
```

> **TS difference:** the concrete connector classes are on subpaths
> (`shyftlabs-continuum-ts/connectors/redis`, `/vector-store`, `/temporal`, `/langfuse`), and
> each service client is an optional peer dependency loaded on first
> `connect()`. A connector whose client is not installed reports `false` from
> `aping()` and throws from `connect()`; the registry and `describe()` work
> without any of them.

---

## 1 · Quick start

```ts
import {
  getConnector,
  healthCheckAll,
  listConnectors,
  registerDefaultConnectors,
} from "shyftlabs-continuum-ts/connectors";

registerDefaultConnectors();      // the four built-ins; idempotent

listConnectors();                 // ["langfuse", "redis", "temporal", "vector_store"]

const redis = getConnector("redis");
redis.describe();                 // { name: "redis", enabled: true, configured: true, mode: "local_docker", host: ... }
await redis.aping();              // true / false: never throws

const report = await healthCheckAll(); // probe every enabled connector at once
```

From inside an app you can also reach the registry through the container, which
registers the built-ins on first access:

```ts
import { getContainer } from "shyftlabs-continuum-ts/runtime";

const connectors = getContainer().connectors; // Record<string, BaseConnector>
```

---

## 2 · Connection modes

Every connector reports a `ConnectionMode`, **inferred from configuration**: no
manual flag needed:

| Mode | When | Inferred from |
|---|---|---|
| `LOCAL_DOCKER` | Default host/ports (e.g. `continuum up`) | Host is `localhost` / `127.0.0.1` / the compose service name |
| `CLOUD` | Managed / API-key endpoint | An API key / token is set, or TLS is on |
| `CUSTOM` | An explicit non-default host with no cloud credential | Host is set but matches neither of the above |
| `DISABLED` | Turned off | The service's `enabled` flag is `false` |

`import { ConnectionMode } from "shyftlabs-continuum-ts/connectors"`

The values are the Python strings (`"local_docker"`, `"cloud"`, `"custom"`,
`"disabled"`), so health JSON is identical across SDKs.

This is what makes "connect via API keys, local docker, etc." work: you set the
relevant env vars and the connector picks the right mode. For example, Redis is
`LOCAL_DOCKER` against `localhost`, but flips to `CLOUD` on a remote host once
`SESSION_REDIS_SSL` is on; Temporal flips to `CLOUD` when `TEMPORAL_TLS` or
`TEMPORAL_API_KEY` is set.

---

## 3 · The `BaseConnector` interface

`import { BaseConnector } from "shyftlabs-continuum-ts/connectors"`

```ts nocheck
abstract class BaseConnector<T = unknown> {
  readonly name: string;

  abstract get isEnabled(): boolean;   // turned on by config
  abstract isConfigured(): boolean;    // minimum settings to connect are present
  abstract get mode(): ConnectionMode; // inferred connection mode
  abstract connect(): Promise<T>;      // open & return a client; may throw

  aping(): Promise<boolean>;           // liveness probe; never throws (default: try connect())
  describe(): ConnectorDescription;    // diagnostics, secrets masked
}
```

There are two flavors, both behind this one interface:

- **We own the client**: `connect()` returns the live client and the connector
  *is* the connection. Redis, Temporal, and Langfuse work this way.
- **A library owns the client**: e.g. mem0 builds its own vector-store client
  from a config object. Here `connect()` returns a standalone *probe* client used
  only for health checks, and the connector additionally exposes a
  config-producing method the library consumes (`VectorStoreConnector.toMem0Block()`).
  The connector stays the single source of truth for connection params and mode.

`aping()` and `describe()` have defaults; `describe()` is overridden by each
built-in to add masked, service-specific fields.

---

## 4 · Built-in connectors

| Name | Owns client? | Modes hinge on | Key `describe()` fields |
|---|---|---|---|
| `redis` | yes | `SESSION_REDIS_SSL` → cloud; localhost → local-docker | `host`, `port`, `db`, `ssl`, `password` (masked) |
| `vector_store` | no (mem0 owns it) | API key/token → cloud; localhost → local-docker | `provider` (`milvus`/`qdrant`), `host`, `port`, `collection`, `token`/`api_key` (masked) |
| `temporal` | yes | `TEMPORAL_TLS` / `TEMPORAL_API_KEY` → cloud | `host`, `namespace`, `tls`, `api_key` (masked) |
| `langfuse` | yes | local host hint → local-docker; else cloud | `host`, `public_key` / `secret_key` (masked) |

### `redis`
`import { RedisConnector } from "shyftlabs-continuum-ts/connectors/redis"`

The single place that builds the Redis client. `aping()` issues a real `PING`.
Backed by `SessionConfig`.

> **TS difference:** the client is one `ioredis` instance, not redis-py's
> `BlockingConnectionPool`. The redis-py pool kwargs map to ioredis options:
> socket timeouts become `connectTimeout` / `commandTimeout` (5 s each), the
> connection is opened lazily (`lazyConnect`), and `SESSION_REDIS_SSL=true`
> (redis-py's `SSLConnection`) becomes `tls: {}`. `SESSION_REDIS_SSL_CERT_REQS=none`
> sets `tls.rejectUnauthorized = false`, and `SESSION_REDIS_SSL_CA_CERTS` is read
> into `tls.ca`. `buildRedisOptions(config)` returns those options if you build
> your own client.

### `vector_store`
`import { VectorStoreConnector } from "shyftlabs-continuum-ts/connectors/vector-store"`

Wraps the Milvus (default) or Qdrant configuration from `MemoryConfig`.
`toMem0Block()` is the **single source of truth** for the mem0 `vector_store`
config block that `MemoryConfig.to_mem0_config()` consumes, so connection
params live in exactly one place (`toMem0JsBlock()` gives the same block with
the camelCase keys of the `mem0ai` npm package). `connect()` returns a
standalone probe client (not the one mem0 uses); `aping()` lists collections.

### `temporal`
`import { TemporalConnector } from "shyftlabs-continuum-ts/connectors/temporal"`

Opens a Temporal client (`@temporalio/client`) with optional TLS and API key
(Temporal Cloud). `connect(host?, namespace?)` accepts optional overrides.
Backed by `TemporalConfig`.

### `langfuse`
`import { LangfuseConnector } from "shyftlabs-continuum-ts/connectors/langfuse"`

Brings observability under the same interface. Authenticates with a
public/secret key pair; `aping()` checks the keys with one
`GET {host}/api/public/projects` (what Langfuse's `auth_check()` does), so it
needs only `fetch` and runs on edge runtimes.

> **Why no `llm` connector?** LLM providers are intentionally *not* modeled as a
> connector. They are a per-request **router** (provider chosen by model prefix,
> optional Smart Gateway, fallback chains), not a persistent connection: there
> is no single client to own. They keep their existing routing layer.

---

## 5 · The registry

`import { allConnectors, getConnector, healthCheckAll, listConnectors, registerConnector, registerDefaultConnectors, unregisterConnector } from "shyftlabs-continuum-ts/connectors"`

| Function | Returns | Notes |
|---|---|---|
| `registerConnector(name, connector, { replace })` | `void` | Throws `ValueError` on duplicate unless `replace: true` |
| `getConnector(name)` | `BaseConnector` | Throws `KeyError` (lists available names) if absent |
| `listConnectors()` | `string[]` | Sorted names |
| `allConnectors()` | `Record<string, BaseConnector>` | Snapshot |
| `registerDefaultConnectors({ replace })` | `void` | Registers the four built-ins; idempotent (`replace` defaults to `true`) |
| `unregisterConnector(name)` | `void` | No error if absent (for tests) |
| `healthCheckAll()` | `Record<string, Record<string, unknown>>` | Probes every **enabled** connector; disabled ones are reported as `disabled` and never probed |

`ValueError` and `KeyError` are `Error`s whose `name` is the Python exception
name, so the messages and names match Python's.

`healthCheckAll()` output per connector:

```json
{
  "redis":        { "status": "healthy", "name": "redis", "mode": "local_docker", "host": "localhost" },
  "temporal":     { "status": "unhealthy" },
  "vector_store": { "status": "disabled", "mode": "disabled" }
}
```

A disabled service costs **zero** connection attempts: it short-circuits before
`aping()`.

---

## 6 · Adding a new service

The cost is always **config first, then one connector file, then one
registration line**: it does not grow as more connectors are added. Worked
example: an S3 connector.

### Step 1: Add the settings (the fields)

Python adds fields to the global `Settings`. In TS, `settings` is a fixed zod
schema shared with the SDK, so an application's own connector reads its own
config: a small typed object filled from the environment.

```ts
// src/connectors/s3-config.ts
export interface S3Config {
  enabled: boolean;
  endpoint: string;              // local docker (minio)
  accessKey: string | null;      // api key → cloud
  secretKey: string | null;
  bucket: string;
}

export function s3ConfigFromEnv(env = process.env): S3Config {
  return {
    enabled: env.S3_ENABLED === "true",
    endpoint: env.S3_ENDPOINT ?? "http://localhost:9000",
    accessKey: env.S3_ACCESS_KEY ?? null,
    secretKey: env.S3_SECRET_KEY ?? null,
    bucket: env.S3_BUCKET ?? "continuum",
  };
}
```

That's the minimum. Keep the env var names in the same `SERVICE_FIELD` shape
as the built-ins so `.env` stays readable.

### Step 2: Write the connector

Create one file with a `BaseConnector` subclass. Set `name` and implement
`isEnabled` / `isConfigured` / `mode` / `connect`; override `aping` /
`describe` when a cheaper probe or richer (masked) diagnostics exist.

```ts
// src/connectors/s3.ts
import { maskValue } from "shyftlabs-continuum-ts/core";
import { BaseConnector, ConnectionMode, type ConnectorDescription } from "shyftlabs-continuum-ts/connectors";

interface S3Config {
  enabled: boolean;
  endpoint: string;
  accessKey: string | null;
  secretKey: string | null;
  bucket: string;
}

/** The client your app uses; for example the AWS SDK's S3Client. */
interface S3Client {
  listBuckets(): Promise<unknown>;
}
declare function createS3Client(config: S3Config): S3Client;

export class S3Connector extends BaseConnector<S3Client> {
  override readonly name: string = "s3";

  constructor(private readonly config: S3Config) {
    super();
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  isConfigured(): boolean {
    return Boolean(this.config.endpoint);
  }

  get mode(): ConnectionMode {
    if (!this.config.enabled) return ConnectionMode.DISABLED;
    if (this.config.accessKey) return ConnectionMode.CLOUD; // api key → cloud
    if (this.config.endpoint.includes("localhost")) return ConnectionMode.LOCAL_DOCKER; // minio
    return ConnectionMode.CUSTOM;
  }

  async connect(): Promise<S3Client> {
    return createS3Client(this.config);
  }

  override async aping(): Promise<boolean> {
    try {
      await (await this.connect()).listBuckets();
      return true;
    } catch {
      return false;
    }
  }

  override describe(): ConnectorDescription {
    return {
      ...super.describe(),
      endpoint: this.config.endpoint,
      access_key: this.config.accessKey ? maskValue(this.config.accessKey) : null,
    };
  }
}
```

### Step 3: Register it (one line)

```ts
import { type BaseConnector, registerConnector } from "shyftlabs-continuum-ts/connectors";

declare const s3: BaseConnector; // new S3Connector(s3ConfigFromEnv()), from steps 1 and 2

registerConnector("s3", s3, { replace: true });
```

> **TS difference:** a built-in is registered inside
> `registerDefaultConnectors()`; your own connector is registered by your app
> at startup, next to that call. There is no need to edit the SDK.

### Step 4: Use it

```ts
import { getConnector } from "shyftlabs-continuum-ts/connectors";
import { getContainer } from "shyftlabs-continuum-ts/runtime";

const s3 = getContainer().connectors.s3 ?? getConnector("s3");
const client = await s3.connect(); // live client (you own it)
```

It is now automatically in `healthCheckAll()`, gets uniform
mode/describe/secret-masking, and is configurable via env (api key → cloud,
localhost → docker).

### Which flavor?

- **You own the client** (S3, Postgres, Kafka, Redis, Temporal) → implement
  `connect()` returning the live client; consumers call it. *(the Redis/Temporal
  pattern)*
- **A library owns the client** (like mem0) → implement a `to<Lib>Block()` /
  config method the library consumes, and use `connect()` only for a
  health-probe client. *(the VectorStore pattern)*

In short: **config first** (even if it's just a few env-backed fields), **then
the connector, then one registration line.**

---

## 7 · Gotchas

- **`aping()` never throws**: it resolves `false` on any failure (timeout, auth,
  service down, client package not installed). Build dashboards on the
  boolean, not on exceptions.
- **`describe()` masks secrets**: passwords, tokens, and API keys come back
  masked, so it is safe to log or print (the `/connectors` playground command
  does exactly this).
- **`mode` is inferred, not stored**: change the underlying config (host, TLS,
  API key) and the mode follows automatically. There is no separate "mode"
  setting to keep in sync.
- **Vector store config has one home**: never hand-build the mem0
  `vector_store` block; call `new VectorStoreConnector(config).toMem0Block()` so
  Milvus/Qdrant params stay consistent.
- **Disabled ≠ unhealthy**: a turned-off connector reports `disabled` in
  `healthCheckAll()` and is never probed; don't alert on it.
- **The registry starts empty.** `listConnectors()` returns `[]` until
  `registerDefaultConnectors()` runs (the container's `connectors` getter runs
  it for you).
