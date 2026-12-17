# Core Module

The "plumbing" layer. In TypeScript it is split in two packages: `shyftlabs-continuum-ts/runtime` (Python
`continuum.core`: container, lifecycle, health) and the platform-neutral `shyftlabs-continuum-ts/core` (settings,
logging, exceptions, protocols, async context). The core module owns:

- **`Container`**: the dependency-injection container that lazily creates and shares `LLMClient`,
  `MemoryClient`, `SessionClient`, `TracingManager`, the Langfuse client, and the global `ToolExecutor`.
- **`OrchestratorLifecycle`**: orderly startup/shutdown with health checks, signal handling, and
  graceful resource cleanup.
- **`HealthCheck`**: pluggable health probes for Redis, Qdrant/Milvus, Langfuse, the LLM provider,
  Temporal and session persistence.
- **`ContextManager`**: async-safe execution-context propagation via `AsyncLocalStorage` (Python:
  `contextvars`).

```ts
import {
  checkAllHealth,
  ConfigValidationIssue,
  Container,
  ContainerConfig,
  getContainer,
  getHealthChecker,
  getLifecycleManager,
  HealthCheck,
  HealthCheckResult,
  HealthStatus,
  initializeOrchestrator,
  OrchestratorLifecycle,
  resetContainer,
  shutdownOrchestrator,
  validateConfiguration,
} from "shyftlabs-continuum-ts/runtime";
```

> **TS difference:** importing `shyftlabs-continuum-ts/runtime` (or `shyftlabs-continuum-ts`, which re-exports it)
> registers the global container with `shyftlabs-continuum-ts/core`'s container locator. The leaf packages (agent,
> session, memory, llm, system-one) find the container through that locator, so they do not depend on
> the runtime package. Without the import, `new AgentRunner()` with no clients throws
> `No container locator registered: import shyftlabs-continuum-ts/runtime first`.
> `shyftlabs-continuum-ts/runtime/core` exports exactly Python `continuum.core.__all__`.

---

## 1 · Quick start

```ts
import { getLifecycleManager } from "shyftlabs-continuum-ts/runtime";

const lifecycle = getLifecycleManager();
const result = await lifecycle.initialize();
if (!result.success) {
  console.log("startup errors:", result.errors);
} else {
  // … run your agents
  await lifecycle.shutdown();
}
```

Or with explicit resource management (Python's `async with`):

```ts
import { getLifecycleManager } from "shyftlabs-continuum-ts/runtime";

await using lifecycle = await getLifecycleManager().enter();
// … shut down automatically when the block ends
console.log(lifecycle.state);
```

> **TS difference:** `async with` becomes `await using x = await lifecycle.enter()` (TypeScript 5.2+,
> `Symbol.asyncDispose`). `enter()` throws when initialization failed and `failOnUnhealthy` is set, like
> Python's `__aenter__`.

---

## 2 · `Container` (Dependency Injection)

`import { Container, ContainerConfig, getContainer, resetContainer } from "shyftlabs-continuum-ts/runtime";`

A **process-wide singleton** that lazily initializes every shared client on first access.
`new AgentRunner()` reaches for it when no clients or container are passed explicitly.

### `ContainerConfig`

| Field | Type | Default | Purpose |
|---|---|---|---|
| `autoInitialize` | `boolean` | `true` | If `false`, properties don't auto-init (test injection) |
| `enableMemory` | `boolean` | `settings.memoryEnabled` | If `false`, `memoryClient` returns `null` |
| `enableSession` | `boolean` | `settings.sessionEnabled` | If `false`, `sessionClient` returns `null` |
| `enableLangfuse` | `boolean` | `settings.langfuseEnabled` | If `false`, `langfuseClient`/`tracingManager` return `null` |
| `llmConfig` | `LLMClientOptions \| null` | `null` | Forwarded to `new LLMClient(...)` |
| `memoryConfig` | `MemoryConfigInit \| null` | `null` | Forwarded to `new MemoryConfig(...)` |
| `sessionConfig` | `SessionConfigInit \| null` | `null` | Forwarded to `new SessionConfig(...)` |
| `langfuseConfig` | `ObservabilityConfigInput \| null` | `null` | Forwarded to `ObservabilityConfig` |

### Properties (lazy getters)

| Property | Returns | When |
|---|---|---|
| `llmClient` | `LLMClient` | Always |
| `memoryClient` | `MemoryClient \| null` | `null` if memory disabled |
| `sessionClient` | `SessionClient \| null` | `null` if session disabled |
| `sessionProvider` | `BaseSessionProvider \| null` | Underlying provider |
| `langfuseClient` | `unknown` | `null` if Langfuse disabled |
| `tracingManager` | `TracingManager \| null` | `null` if Langfuse disabled |
| `toolExecutor` | `ToolExecutor \| null` | Set by you via `setToolExecutor()` |
| `systemOneClassifier` | `ISystemOneClassifier \| null` | Set by you, or built from `SYSTEM_ONE_BACKEND` |
| `connectors` | `Record<string, BaseConnector>` | The registered service connectors |
| `backgroundTasks` | `BackgroundTaskRegistry` | Fire-and-forget work, drained on shutdown |

### Setters (for tests / custom wiring)

`setLlmClient(client)`, `setMemoryClient(client)`, `setSessionClient(client, provider?)`,
`setLangfuseClient(client)`, `setTracingManager(manager)`, `setToolExecutor(executor)`,
`setSystemOneClassifier(classifier)`. Each setter accepts the concrete class **or** any object that
satisfies the matching interface (`ILLMClient`, `IMemoryClient`, `ISessionClient`,
`ISystemOneClassifier`).

### Predicates

`hasLlmClient()`, `hasMemoryClient()`, `hasSessionClient()`, `hasLangfuseClient()`,
`hasToolExecutor()`, `hasSystemOneClassifier()`.

### Lifecycle methods

- `initializeAll(): Record<string, boolean>`: eagerly init everything; returns per-client success
- `reset()`: clear all clients (testing only)
- `await shutdown()`: flush Langfuse, close LLM/memory/session with timeouts; respects
  `settings.sharedServicesEnabled`
- `await using container = getContainer()`: calls `shutdown()` on dispose

### Global access

```ts
import { ContainerConfig, getContainer, resetContainer } from "shyftlabs-continuum-ts/runtime";

let container = getContainer(); // default singleton
container = getContainer(new ContainerConfig({ enableMemory: false })); // first call only
resetContainer(); // tests
```

---

## 3 · `OrchestratorLifecycle`

`import { OrchestratorLifecycle, getLifecycleManager } from "shyftlabs-continuum-ts/runtime";`

```ts
import { OrchestratorLifecycle } from "shyftlabs-continuum-ts/runtime";

const lifecycle = new OrchestratorLifecycle({
  shutdownTimeout: 10.0,
  failOnUnhealthy: false,
  verifyConnections: true,
  enableSignalHandlers: true,
});
const result = await lifecycle.initialize();
```

| Option | Default | Purpose |
|---|---|---|
| `shutdownTimeout` | `10.0` | Seconds for graceful shutdown |
| `failOnUnhealthy` | `false` | Abort init when health checks fail |
| `verifyConnections` | `true` | Eager connect at startup (Redis/Qdrant/Langfuse) |
| `enableSignalHandlers` | `true` | Register SIGINT/SIGTERM. **Set `false` when your HTTP framework or host handles signals** |

### Properties

- `state: LifecycleState`: `not_initialized` → `initializing` → `running` → `shutting_down` →
  `shutdown` (or `failed`); compare with `LifecycleState.RUNNING` etc.
- `isRunning: boolean`

### Methods

- `registerShutdownCallback(fn)`: an async function to run during shutdown
- `await initialize(): InitializationResult`:
  1. `validateConfiguration()`
  2. Initialize the global `Container`
  3. Run health checks
  4. Abort if `failOnUnhealthy: true` and any check fails
  5. Register signal handlers (if enabled)
- `await shutdown()`: invoke registered callbacks, then `container.shutdown()`
- `await getHealth(): OverallHealthResult`
- `await using lifecycle = await lifecycle.enter()`

Signal handlers use `process.on` on Node and Bun, and `Deno.addSignalListener` on Deno.

### `InitializationResult`

| Field | Type | Notes |
|---|---|---|
| `success` | `boolean` | |
| `state` | `LifecycleState` | |
| `health` | `OverallHealthResult \| null` | |
| `errors` | `string[]` | Configuration / startup errors |
| `warnings` | `string[]` | Non-fatal |
| `initializedAt` | `Date` | |

`toDict()` for serialization (snake_case keys, as Python).

### Convenience module-level functions

```ts
import { initializeOrchestrator, shutdownOrchestrator, validateConfiguration } from "shyftlabs-continuum-ts/runtime";

const result = await initializeOrchestrator({ failOnUnhealthy: false, verifyConnections: true });
await shutdownOrchestrator();

const [errors, warnings] = validateConfiguration(); // both ConfigValidationIssue[]
console.log(result.success, errors.map(String), warnings.length);
```

`ConfigValidationIssue` is a **data class** (`field`, `message`, `severity`); Python calls it
`ConfigurationError`, the same name as the *exception* in `continuum.exceptions`.

> **TS difference:** to avoid the clash, the data class is exported as `ConfigValidationIssue`
> everywhere (and also under its Python name from `shyftlabs-continuum-ts/runtime/core` only). `ConfigurationError`
> from `shyftlabs-continuum-ts/core` and `shyftlabs-continuum-ts` is always the exception.

---

## 4 · Health checks

`import { HealthCheck, HealthCheckResult, HealthStatus, OverallHealthResult, getHealthChecker, checkAllHealth } from "shyftlabs-continuum-ts/runtime";`

### `HealthStatus`

```ts nocheck
const HealthStatus = { HEALTHY: "healthy", UNHEALTHY: "unhealthy", DEGRADED: "degraded", UNKNOWN: "unknown" } as const;
```

### `HealthCheckResult`

- `name`, `status`, `message`, `latencyMs`, `details`, `checkedAt`

### `OverallHealthResult`

- `status: HealthStatus`: worst of all child statuses
- `checks: HealthCheckResult[]`
- `totalLatencyMs`
- `toDict()` keys results by check name (snake_case keys, as Python)

### Built-in checks

`HealthCheck` automatically registers: `redis`, `qdrant` or `milvus` (following
`VECTOR_STORE_PROVIDER`), `langfuse`, `llm`, `temporal` and `session_persistence`. Probes load their
clients as optional peers (`ioredis`, `@qdrant/js-client-rest`, `@zilliz/milvus2-sdk-node`,
`@temporalio/client`); a probe whose peer is not installed returns a result instead of throwing.

```ts
import { getHealthChecker } from "shyftlabs-continuum-ts/runtime";

const checker = getHealthChecker();
const result = await checker.checkAll(10.0);
console.log(result.status, result.checks.map((c) => c.name));
```

### Custom checks

```ts
import { getHealthChecker, HealthCheckResult, HealthStatus } from "shyftlabs-continuum-ts/runtime";

async function checkMyApi(signal?: AbortSignal): Promise<HealthCheckResult> {
  const start = performance.now();
  try {
    await fetch("https://api.example.com/ping", { signal });
    return new HealthCheckResult({
      name: "my_api",
      status: HealthStatus.HEALTHY,
      latencyMs: performance.now() - start,
    });
  } catch (e) {
    return new HealthCheckResult({ name: "my_api", status: HealthStatus.UNHEALTHY, message: String(e) });
  }
}

getHealthChecker().registerCheck("my_api", checkMyApi);
```

A check receives an `AbortSignal` that aborts when its timeout expires, so it can stop its I/O.
`checkAllHealth(10.0)` is a module-level shorthand for `getHealthChecker().checkAll(10.0)`.

---

## 5 · Execution context

```ts
import {
  ContextManager,
  ContextScope,
  type ContextToken,
  ExecutionContext,
  getAgentName,
  getContextManager,
  getCurrentContext,
  getRunId,
  getSessionId,
  getSpanId,
  getTraceId,
  getUserId,
} from "shyftlabs-continuum-ts/core";
```

A thin wrapper around `AsyncLocalStorage`-backed context variables (the TS equivalent of Python
`contextvars`): a value set inside a scope is visible to everything that scope awaits or starts, and
never leaks into concurrent requests. The agent runner manages this for you; reach for it directly only
when writing custom executors.

```ts
import { getContextManager, getUserId } from "shyftlabs-continuum-ts/core";

const mgr = getContextManager();

mgr.context({ traceId: "abc", userId: "u1" }).run((ctx) => {
  console.log(ctx.traceId);
  console.log(getUserId()); // "u1"
});

await mgr.context({ userId: "u2" }).runAsync(async () => {
  await Promise.resolve();
  console.log(getUserId()); // still "u2" after the await
});
```

`mgr.spanContext("xyz")` and `mgr.agentContext("planner")` are convenience scopes.

> **TS difference:** Python's `with mgr.context(...) as ctx:` becomes `scope.run(fn)` (sync) or
> `scope.runAsync(fn)` (async); `enter()` / `exit()` exist for code that cannot wrap a callback.
> `shyftlabs-continuum-ts/core` takes `AsyncLocalStorage` from `node:async_hooks` where the runtime provides it
> (Node, Bun, Deno, and edge runtimes with Node compatibility). Elsewhere (browsers) it falls back to a
> synchronous stack that is not safe across concurrent awaits.

---

## 6 · Protocols

`import type { ILLMClient, IMemoryClient, ISessionClient, ISystemOneClassifier } from "shyftlabs-continuum-ts/core";`

Structural interfaces for swapping in mocks or custom clients without inheriting from the framework's
classes. `isLLMClient(x)`, `isMemoryClient(x)`, `isSessionClient(x)` and `isSystemOneClassifier(x)`
are the runtime checks (Python `isinstance` on a `@runtime_checkable` protocol: only the members are
checked).

- `ILLMClient`: `chat()`, `chatStream()`, `countTokens()`
- `IMemoryClient`: `isEnabled` property, `search()`, `add()`
- `ISessionClient`: `isEnabled` property, `getConversationHistory()`, `addMessage()`
- `ISystemOneClassifier`: `name`, `model`, `capabilities`, `classify()`

`Container.set*Client()` accepts any object satisfying the corresponding interface.

---

## 7 · `Settings` & environment

`import { settings, Settings, getSettings, resetSettings } from "shyftlabs-continuum-ts/core";`

A zod-validated settings object with the same 131 fields, env names and defaults as Python's
pydantic-settings `Settings`. Field names are camelCase (`settings.sessionRedisPort` for
`SESSION_REDIS_PORT`). See [`installation.md`](installation.md) for the full env-var reference.

`settings.repr()` (also `toString()` and `console.log`) masks all secret/key/password fields, so it is
safe to log `settings`; `JSON.stringify(settings)` masks them too. `settings` is the singleton returned
by `getSettings()`.

```ts
import { settings } from "shyftlabs-continuum-ts/core";

console.log(settings.defaultLlmModel, settings.sessionRedisPort);
console.log(String(settings)); // Settings(openai_api_key='****abcd', …)
```

> **TS difference (load semantics):** `.env` is read once, when `shyftlabs-continuum-ts/core` is first imported,
> with the runtime's `process.loadEnvFile`; it never overrides a variable already set and does no
> `${VAR}` interpolation. Changing `process.env` later has no effect until `resetSettings()` re-reads it
> into the same `settings` object (meant for tests). An invalid value throws `ConfigurationError` at
> import instead of pydantic's `ValidationError`.

---

## 8 · Exception model

```ts
import {
  ConfigurationError,
  ErrorCategory,
  ErrorSeverity,
  getErrorReporter,
  LangfuseError,
  NetworkError,
  ObservabilityError,
  OrchestratorError,
  ProviderError,
  setErrorReporter,
  TracingError,
  ValidationError,
  wrapException,
} from "shyftlabs-continuum-ts/core";
```

Every typed exception in the SDK descends from `OrchestratorError` (itself an `Error`), which carries:

- `message`, `errorCode`
- `category: ErrorCategory`: `CONFIGURATION`, `AUTHENTICATION`, `RATE_LIMIT`, `TIMEOUT`, `VALIDATION`,
  `NETWORK`, `PROVIDER`, `INTERNAL`, `OBSERVABILITY`, `UNKNOWN`
- `severity: ErrorSeverity`: `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`
- `context: Record<string, unknown>`: extras (auto-redacts sensitive keys)
- `originalError: Error | null`
- `traceId`, `spanId`
- `shouldReport: boolean`

`toDict()` and `toString()` redact sensitive context; `toDict()` keeps Python's snake_case keys and error
codes, so serialized errors match across languages.
`wrapException(error, ErrorClass, message?, options?)` converts a third-party error while preserving
the original:

```ts
import { NetworkError, wrapException } from "shyftlabs-continuum-ts/core";

try {
  await fetch("http://localhost:1");
} catch (e) {
  const wrapped = wrapException(e, NetworkError, "ping failed");
  console.log(wrapped.errorCode, wrapped.category, wrapped.originalError?.name);
}
```

> **TS difference:** constructors take `(message, options)` with camelCase options
> (`new ProviderError("…", { provider: "openai" })`); Python's `str(e)` is `e.toString()`.

---

## 9 · Patterns

### Test container

```ts
import { AgentRunner } from "shyftlabs-continuum-ts/agent";
import type { ILLMClient } from "shyftlabs-continuum-ts/core";
import { Container, ContainerConfig } from "shyftlabs-continuum-ts/runtime";

declare const mockLlm: ILLMClient; // e.g. a scripted fake from your tests

const container = new Container(new ContainerConfig({ autoInitialize: false }));
container.setLlmClient(mockLlm);
container.setMemoryClient(null);
container.setSessionClient(null);
const runner = new AgentRunner({ container });
```

See [`testing.md`](testing.md) for ready-made fakes and recorded LLM cassettes.

### HTTP server lifespan

Python wires the lifecycle into a FastAPI lifespan. In TypeScript, initialize before you listen and
shut down when the server closes; let the framework or host own the signals:

```ts
import { createServer } from "node:http";
import { OrchestratorLifecycle } from "shyftlabs-continuum-ts/runtime";

const lc = new OrchestratorLifecycle({ enableSignalHandlers: false });
await lc.initialize();

const server = createServer((_req, res) => res.end("ok"));
server.on("close", () => void lc.shutdown());
server.listen(8000);
process.once("SIGTERM", () => server.close());
```

### Disable everything but the LLM

```ts
import { Container, ContainerConfig } from "shyftlabs-continuum-ts/runtime";

const container = new Container(
  new ContainerConfig({ enableMemory: false, enableSession: false, enableLangfuse: false }),
);
```

### Health-gated startup

```ts
import { getLifecycleManager } from "shyftlabs-continuum-ts/runtime";

const result = await getLifecycleManager({ failOnUnhealthy: true }).initialize();
if (!result.success) {
  console.log(JSON.stringify(result.toDict(), null, 2));
  process.exit(1);
}
```

---

## 10 · Gotchas

- **`Container` is a singleton.** The first call to `getContainer()` wins the configuration.
  `resetContainer()` to re-configure. It is per module instance: each `worker_threads` thread (and each
  copy of the package a bundler duplicates) has its own container.
- **Lifecycle signal handlers conflict with hosts that own signals.** Pass
  `enableSignalHandlers: false` in HTTP frameworks, serverless handlers, test runners and REPLs.
- **`sharedServicesEnabled: true`** (the default, `SHARED_SERVICES_ENABLED`) means `container.shutdown()`
  does *not* close Redis or flush Langfuse: set it to `false` if your app is the sole owner.
- **Two "configuration errors".** The exception `ConfigurationError` (`shyftlabs-continuum-ts/core`) and the
  validation data class `ConfigValidationIssue` (`shyftlabs-continuum-ts/runtime`; Python's `core.lifecycle`
  dataclass of the same name as the exception).
- **`autoInitialize: false`** containers won't connect to anything until you call `initializeAll()` or
  set every client by hand.
- **Import `shyftlabs-continuum-ts/runtime` once.** Leaf packages reach the container only through the locator it
  registers; a script that imports only `shyftlabs-continuum-ts/agent` and builds `new AgentRunner()` without clients
  throws until something imports the runtime.
- **Settings are read once.** Editing `.env` or `process.env` after the first import changes nothing
  until the process restarts (or `resetSettings()` in tests).
