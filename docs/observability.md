# Observability Module

Tracing, metrics, error reporting, and a multi-provider abstraction.
The default provider is **Langfuse** (self-hosted via the included
docker-compose profile, or Langfuse Cloud), with the architecture
designed to plug in alternatives like Vertex or Datadog.

What you get:
- `TracingManager` with `Trace`, `Span`, `GenerationSpan`
- `observe`, `traceTool`, `traceAgent` wrappers (higher-order functions that
  also work as TS 5 method decorators)
- `MetricsCollector` for latency, token usage, errors, and cost estimates
- `ErrorReporter` with a bounded queue and auto-flush
- Async-safe context propagation via AsyncLocalStorage
- A provider registry pattern for plugging in additional backends

`import { ErrorReporter, GenerationSpan, getErrorReporter, getMetricsCollector, getProvider, getProviderManager, getProviderRegistry, initializeObservability, isInitialized, MetricsCollector, ObservabilityConfig, ObservabilityProvider, ObservationContext, observe, ProviderManager, ProviderRegistry, registerProvider, reportError, reportException, resetInitialization, Span, SpanLevel, Trace, TracingManager, traceAgent, traceTool } from "shyftlabs-continuum-ts/observability"`
(…plus the trace context helpers of §5)

Install:

```bash
pnpm add shyftlabs-continuum-ts   # includes langfuse
```

> **TS difference:** every name is camelCase (`trace_tool` → `traceTool`,
> `report_error` → `reportError`). For mechanically ported code,
> `shyftlabs-continuum-ts/observability/compat` exports the snake_case aliases. Option and
> payload objects that mirror Langfuse / Python keyword arguments keep their
> snake_case keys (`user_id`, `session_id`, `status_message`), so they read the
> same as the wire format.

---

## 1 · Quick start

Tracing is on by default. With Langfuse running on `localhost:3000` and
the public/secret keys in `.env`, every LLM call, tool call, and agent
run is traced automatically.

To trace your own functions:

```ts
import { observe } from "shyftlabs-continuum-ts/observability";

const runPipeline = observe({ name: "my-pipeline", captureOutput: true })(
  async (data: unknown) => {
    // ...
    return data;
  },
);
```

> **TS difference:** Python's `@observe(...)` decorator syntax works only on
> class methods in TypeScript. For a plain function, call the wrapper:
> `observe(options)(fn)` returns a traced function with the same signature. On
> a method, `@observe({ ... })` works as a TS 5 (standard) decorator.

Turn observability off entirely with `LANGFUSE_ENABLED=false`: every
tracing call no-ops.

---

## 2 · `ObservabilityConfig`

`import { ObservabilityConfig } from "shyftlabs-continuum-ts/observability"`

A class validated with zod. Defaults read from the global `settings`; the field
names are the Python ones.

| Field | Type | Default | Description |
|---|---|---|---|
| `providers` | `string[]` | `[]` | Provider names (e.g. `["langfuse"]`); empty = legacy auto-detect |
| `provider_configs` | `Record<string, object>` | `{}` | Per-provider config |
| `enabled` | `boolean` | `settings.langfuseEnabled` | Legacy switch |
| `public_key` | `string \| null` | `settings.langfusePublicKey` | |
| `secret_key` | `string \| null` | `settings.langfuseSecretKey` | |
| `host` | `string` | `settings.langfuseHost` | |
| `sample_rate` | `number` | `settings.langfuseSampleRate` | 0.0–1.0 |
| `flush_interval` | `number` | `settings.langfuseFlushInterval` | Seconds |
| `flush_at` | `number` | `settings.langfuseFlushAt` | Event count threshold |
| `debug` | `boolean` | `settings.langfuseDebug` | Verbose tracing logs |
| `release` | `string \| null` | `settings.langfuseRelease` | |
| `environment` | `string` | `settings.environment` | `development` / `staging` / `production` |
| `default_tags` | `string[]` | `[]` | Applied to every trace |
| `default_metadata` | `Record<string, unknown>` | `{}` | Applied to every trace |

Methods: `isConfigured()`, `getProviderConfig(name)`,
`toLangfuseKwargs()`, `toDict()`.

```ts
import { ObservabilityConfig } from "shyftlabs-continuum-ts/observability";

const config = new ObservabilityConfig({ providers: ["langfuse"], sample_rate: 0.25 });
```

---

## 3 · `TracingManager`, `Trace`, `Span`, `GenerationSpan`

```ts
import "shyftlabs-continuum-ts/runtime";
import { getContainer } from "shyftlabs-continuum-ts/runtime";

const mgr = getContainer().tracingManager;

await mgr?.traceScope(
  "customer-flow",
  { user_id: "u1", session_id: "s1", metadata: { tier: "pro" }, tags: ["beta"] },
  async (trace) => {
    await mgr.spanScope("step-1", { input: { foo: 1 } }, async (span) => {
      span.event("cache-hit");
    });
  },
);
```

> **TS difference:** `with mgr.trace(...) as trace:` becomes
> `mgr.traceScope(name, options, fn)`, and `with mgr.span(...)` becomes
> `mgr.spanScope(name, options, fn)`. `fn` may be sync or async; the scope ends
> when it returns or its promise settles, and a thrown error is recorded on the
> trace or span before it propagates. For code that cannot use a callback,
> `enterTrace` / `exitTrace(handle, error?)` and `enterSpan` / `exitSpan` are the
> imperative pairs.

### `Trace`
- `id`, `name`
- `update({ ... })`
- `span(name, { input, metadata, level }): Span`
- `generation(name, { model, model_parameters, input, metadata }): GenerationSpan`
- `event(name, { input, output, metadata, level })`
- `score(name, value, { comment, data_type })`
- `getTraceUrl(): string | null`: direct link in the Langfuse UI

### `Span`
- `update(...)`, `end(...)`
- `span(...)`: child spans nest naturally
- `generation(...)`: for LLM calls within the span
- `event(...)`, `score(...)`

### `GenerationSpan` *(LLM calls)*
- `update(...)` and `end(...)` accept
  `usage_prompt_tokens`, `usage_completion_tokens`, `usage_total_tokens`
  for token accounting.
- `score(...)` for quality scores.

### `SpanLevel`
`DEBUG`, `DEFAULT`, `WARNING`, `ERROR`.

---

## 4 · Decorators

`import { ObservationContext, observe, traceAgent, traceTool } from "shyftlabs-continuum-ts/observability"`

### `observe`

```ts
import { observe, SpanLevel } from "shyftlabs-continuum-ts/observability";

const myFunc = observe({
  name: null,                  // defaults to the function name
  captureInput: true,
  captureOutput: true,
  metadata: null,
  level: SpanLevel.DEFAULT,
  argNames: ["query", "limit"], // names for the captured input (see below)
})(async (query: string, limit: number) => [query, limit]);
```

Works on sync and async functions. Captures input args, return value,
exceptions, and timing. Nests under any active span via `SpanScope`.

> **TS difference:** JavaScript has no `inspect.signature`, so parameter names
> cannot be read from the function. Pass `argNames` (and `defaults`) to capture
> the input as a `{name: value}` object like Python does, or `inputMapper` for
> full control; without them the input is captured positionally. Python keyword
> parameters that the TS method takes in one trailing options object go in
> `kwNames` (snake_case): each is read from the options object by its camelCase
> key (`trace_id` from `traceId`), falling back to `defaults`, then `null`, so
> the span input has Python's keys in Python's order. Live objects (an agent, a
> run context, a config) are captured opaquely as `<Name object at 0x...>` or
> their `toString()`, never property by property, so a client holding an API
> key cannot leak into a span. Object outputs go through a zero-argument
> `toDict()` when the model has one (the snake_case dict, standing in for
> pydantic's `model_dump()`), then `toJSON()`, then the public own fields.
> `manager` is accepted and ignored, as in Python.

### `traceTool`

```ts
import { traceTool } from "shyftlabs-continuum-ts/observability";

const myTool = traceTool({
  name: null,
  toolType: "function",   // "function" | "api" | "database" | …
  captureInput: true,
  captureOutput: true,
  metadata: null,
})((city: string) => `sunny in ${city}`);
```

### `traceAgent`

Wraps an entire agent invocation as one trace. The `AgentRunner` adds
this automatically: apply manually only when you bypass the runner.

### `ObservationContext`

`new ObservationContext(name, { spanType: "span", metadata, manager })` is a
manual observation. Use `run(fn)` (sync), or `enter()` / `exit(error?)` around
async work:

```ts
import { ObservationContext } from "shyftlabs-continuum-ts/observability";

declare function doWork(): Promise<unknown>;

const obs = new ObservationContext("pipeline.stage-3", { metadata: { v: 2 } }).enter();
try {
  obs.addMetadata({ items: 42 });
  const result = await doWork();
  obs.setOutput(result);
  obs.exit();
} catch (e) {
  obs.exit(e);
  throw e;
}
```

Methods: `setInput(value)`, `setOutput(value)`, `addMetadata(obj)`,
`setLevel(level)`, `setError(err)`.

> **TS difference:** Python's synchronous `with ObservationContext(...)`
> becomes `run(fn)` for sync code, `enter()` / `exit(error?)` for async code,
> or `using obs = new ObservationContext(...).enter()` (exits without an error
> at the end of the block).

---

## 5 · Trace context (async-safe)

`import { buildLangfuseMetadata, clearTraceContext, getCurrentAgentName, getCurrentRunId, getCurrentSessionId, getCurrentSpanClient, getCurrentSpanId, getCurrentTraceClient, getCurrentTraceId, getCurrentUserId, getParentClient, getParentObservationId, getTraceMetadata, restoreTraceContext, setTraceContext, SpanScope, type TraceContextToken, tracedOperation, TraceScope, truncateData } from "shyftlabs-continuum-ts/observability"`

Everything is built on AsyncLocalStorage (see [core.md §5](core.md#5--execution-context)), so contexts propagate
naturally across `await` and `Promise.all()`.

```ts
import { restoreTraceContext, setTraceContext } from "shyftlabs-continuum-ts/observability";

const token = setTraceContext({ trace_id: "abc", user_id: "u1" });
try {
  // ...
} finally {
  restoreTraceContext(token);
}
```

> **TS difference:** Python's `contextvars` become AsyncLocalStorage. A value
> set inside an `async` function is visible to everything it awaits, and is not
> seen by concurrent callers, exactly as with `contextvars` and
> `asyncio.gather()`. `forkTraceContext(fn)` runs `fn` in a copy of the current
> context (the `copy_context().run` counterpart).

> **TS difference (intentional): each top-level run owns its trace.** In Python
> a run leaves its trace context set when it returns, so every later run in the
> same async context (a script calling `run()` twice, a workflow followed by a
> run) and its scores land on the first run's trace. `AgentRunner.run()`,
> `runStream()`, workflow runs and `fork()` each run in their own forked trace
> context: a top-level call creates one `agent-run-<agent>` trace, and nothing
> is left behind for the caller's next run, so `getCurrentTraceId()` is `null`
> again after it returns. A run started inside a trace you set (a
> `traceScope`, an `observe`d function, `setTraceContext`) still joins that
> trace instead of creating its own, and nested workflow steps share the
> workflow's trace.

> **TS difference (intentional): `fork()` is traced.** `runner.fork(...)` owns
> an `agent-run-<agent>` trace like `run()`, with `turn.N`, `llm_chat`,
> `report_metrics` and `trace_run_end`, and its metadata adds `parent_run_id`
> and `forked_from_step`. Python's fork opens no trace of its own; its spans
> only appear when a previous run's trace context leaked into it.

`getParentObservationId()` returns the current span id if you're
inside one, otherwise the trace id: exactly what Langfuse wants for
nesting child observations.

`truncateData(data, maxSize = 10240)` clips bulky payloads. Default cap
is **10 KB** per field.

---

## 6 · Metrics

`import { getMetricsCollector, getMetricsSummary, initializeMetricsCollector, MetricsCollector, resetMetrics } from "shyftlabs-continuum-ts/observability"`

Each collector keeps the most recent 1000 latency, token, error and per-name custom entries (Python keeps
them all, which grows without bound because every agent run records into the global collector), so stats
and reports cover the latest entries.

### Latency

```ts
import { getMetricsCollector } from "shyftlabs-continuum-ts/observability";

declare const db: { fetchAll(sql: string): Promise<unknown[]> };
const mc = getMetricsCollector();

const rows = await mc.trackLatency(
  "db.query",
  async (m) => db.fetchAll("SELECT * FROM users"),
  { table: "users" },
);
```

Or:

```ts
import { getMetricsCollector } from "shyftlabs-continuum-ts/observability";

getMetricsCollector().recordLatency("db.query", 12.4, { table: "users" });
```

> **TS difference:** `with mc.track_latency(name) as m:` becomes
> `mc.trackLatency(name, fn, metadata?)`: the metric is stopped and recorded
> when `fn` returns or its promise settles (even if it throws), and the
> callback's `m.duration_ms` is set once it is stopped. `startLatency()` /
> `addLatency()` are the manual pair.

### Token usage

`TokenUsageMetric` carries `prompt_tokens`, `completion_tokens`,
`total_tokens`, `model`, `timestamp`. Its `costEstimate` getter
returns a USD estimate based on a hardcoded pricing table.

### Errors

`ErrorMetric`: `name`, `error_type`, `error_message`, `timestamp`,
`metadata`. Independent of error reporting (§7).

### Summary

```ts
import { getMetricsSummary, resetMetrics } from "shyftlabs-continuum-ts/observability";

const summary = getMetricsSummary();
// { latency: {...}, tokens: {...}, errors: {...} }
resetMetrics(); // between tests
```

### Custom gauges

`recordMetric(name, value)` records an arbitrary numeric sample under `name`
(retrievable via `getMetricsCollector()._custom_metrics[name]`). Continuum
uses this for operational gauges:

| Metric | Type | Meaning |
|---|---|---|
| `session_persistence_degraded` | gauge `0.0`/`1.0` | `1.0` while the session client has fallen back from Redis to the non-durable in-memory store; `0.0` when persistence is healthy. Emitted on every transition (degrade → `1.0`, healthy resolution → `0.0`). |

Alert on `session_persistence_degraded == 1.0` to catch silent loss of session
durability. See [session.md §10](session.md#10--lazy-initialization--in-memory-fallback)
for what triggers it.

---

## 6b · Health checks

Health checks live in `shyftlabs-continuum-ts/runtime` (Python `continuum.core.health`),
alongside metrics because they serve the same operational dashboards.

```ts
import { HealthCheck, HealthStatus } from "shyftlabs-continuum-ts/runtime";

const report = await new HealthCheck().checkAll(); // all registered checks
```

Each check returns a `HealthCheckResult` (`name`, `status`, `message`,
`latencyMs`, `details`). Statuses: `HEALTHY`, `DEGRADED`, `UNHEALTHY`,
`UNKNOWN`.

### `session_persistence`

Registered by default. Reports whether session persistence has **degraded to
the in-memory store**: distinct from a raw Redis ping, because it reflects what
the `SessionClient` actually did:

| Condition | Status | Message |
|---|---|---|
| Sessions disabled | `HEALTHY` | `Sessions disabled (SESSION_ENABLED=false)` |
| Client not yet created (lazy) | `HEALTHY` | `Session client not initialized yet` |
| Durable backend active | `HEALTHY` | `Session persistence active (durable backend)` |
| Fell back to in-memory | `DEGRADED` | `Session persistence degraded to non-durable in-memory store` |

The check **observes without initializing**: it never force-creates the session
client (which would cascade to the memory client and eagerly connect the vector
store, risking a startup hang). It reads the client only if it already exists.

---

## 7 · Error reporting

`import { disableErrorReporting, enableErrorReporting, ErrorReporter, ErrorReportingContext, flushErrors, getErrorReporter, reportError, reportException } from "shyftlabs-continuum-ts/observability"`

Every `OrchestratorError` with `shouldReport` set is auto-reported.
Manual:

```ts
import { reportError } from "shyftlabs-continuum-ts/observability";

try {
  // ...
} catch (e) {
  reportError(e, { context: "checkout", user_id: "u1" });
}
```

Module-level helpers:

- `reportError(error, { context, trace_id, span_id, user_id, session_id, metadata, immediate })`
- `reportException(context, error, { trace_id, span_id, user_id, metadata })`: call inside a `catch` block. The first argument is a **context string**; the caught error is the second.
- `enableErrorReporting()` / `disableErrorReporting()`
- `flushErrors()`: force the queue to drain (called by lifecycle shutdown)

> **TS difference:** Python's `report_exception(context)` read the live
> exception from `sys.exc_info()`. JavaScript has no ambient "current
> exception", so `reportException` takes the caught error as its second
> argument.

The reporter has a bounded queue (1000 entries; the oldest is dropped) and an
`autoFlushInterval` of 5.0 seconds for its background flush.

---

## 8 · Provider system

`import { getProvider, getProviderManager, getProviderRegistry, initializeObservability, isInitialized, LangfuseProvider, ObservabilityProvider, ProviderCapabilities, ProviderManager, ProviderRegistry, registerProvider, resetInitialization } from "shyftlabs-continuum-ts/observability"`

### `ProviderCapabilities`
```
TRACE / SPAN / GENERATION / EVENT / SCORE
PROMPT_MANAGEMENT / DATASET_MANAGEMENT
ERROR_REPORTING / METRICS / STREAMING / BATCH_FLUSH
```

### Built-in

`LangfuseProvider`: the default (the `langfuse` npm package, an optional peer).

### Registering a custom provider

Subclass `ObservabilityProvider` and implement its abstract members:
`supportsFeature(feature)`, `trace(name, options)`, `span(options)`,
`generation(options)`, `event(options)`, `score(options)`, `flush()` and
`shutdown()`. Then register an instance:

```ts
import { type ObservabilityProvider, registerProvider } from "shyftlabs-continuum-ts/observability";

declare const myProvider: ObservabilityProvider; // new MyProvider("my", {}) where MyProvider extends ObservabilityProvider

registerProvider("my", myProvider);
```

### `ProviderManager`

Aggregates all enabled providers. `mgr.isEnabled` is `true` if any
provider is enabled. `trace`, `span`, `generation`, `event`, `score`
fan out; the first non-null result is returned.

### Initialization

```ts
import {
  initializeObservability,
  isInitialized,
  ObservabilityConfig,
  resetInitialization,
} from "shyftlabs-continuum-ts/observability";

const mgr = initializeObservability(new ObservabilityConfig({ providers: ["langfuse"] }));
console.log(isInitialized()); // true
resetInitialization();        // tests
```

The lifecycle manager calls `initializeObservability()` for you.

> **TS difference:** the optional `langfuse` package is loaded with a dynamic
> `import()` when `shyftlabs-continuum-ts/observability` loads. An `initializeObservability()`
> that runs before that import has finished (static imports, then an
> `LLMClient` or `AgentRunner` built right away) is deferred instead of being
> dropped: `observabilityReady()` awaits the import and finishes it, and the
> runner awaits it before it creates a run's trace, so the first run is traced
> too. Call `await observabilityReady()` yourself only when you create traces
> directly with `TracingManager` at start-up. `isObservabilityDeferred()` tells
> whether one is pending. A missing `langfuse` package is not retried.

---

## 9 · Common patterns

### Trace a custom flow that spans multiple agents

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";
import { getContainer } from "shyftlabs-continuum-ts/runtime";

const runner = new AgentRunner();
const intakeAgent = new BaseAgent({ name: "intake" });
const verifier = new BaseAgent({ name: "verifier" });
const mgr = getContainer().tracingManager;

await mgr?.traceScope("onboarding", { user_id: "u1", session_id: "s1" }, async (trace) => {
  const r1 = await runner.run(intakeAgent, "...", { traceId: trace.id });
  const r2 = await runner.run(verifier, r1.content ?? "", { traceId: trace.id });
  trace.update({ output: r2.content });
});
```

### Score an LLM output

```ts
import { getContainer } from "shyftlabs-continuum-ts/runtime";

getContainer()
  .tracingManager?.getCurrentTrace()
  ?.score("answer.correctness", 0.92, { comment: "auto-graded by judge agent" });
```

### Capture latency

```ts
import { getMetricsCollector } from "shyftlabs-continuum-ts/observability";

declare const retriever: { search(query: string): Promise<string[]> };

const docs = await getMetricsCollector().trackLatency("rag.retrieve", () =>
  retriever.search("refund policy"),
);
```

### Scope a block to specific trace context

```ts
import { LLMClient } from "shyftlabs-continuum-ts/llm";
import { restoreTraceContext, setTraceContext } from "shyftlabs-continuum-ts/observability";

const client = new LLMClient();
const tid = "trace-123";

const token = setTraceContext({ trace_id: tid, user_id: "u1", session_id: "s1" });
try {
  await client.chat([{ role: "user", content: "Hello" }]);
} finally {
  restoreTraceContext(token);
}
```

---

## 10 · Gotchas

- **Langfuse is shared infrastructure by default**
  (`SHARED_SERVICES_ENABLED=true`). `Container.shutdown()` does **not**
  flush or close Langfuse. If your process is the sole owner, set
  `SHARED_SERVICES_ENABLED=false`.
- **Wrappers capture inputs and outputs by default.** Disable
  (`captureInput: false`, `captureOutput: false`) for privacy / payload
  reasons. The 10 KB cap from `truncateData` applies regardless.
- **`observe` on sync functions** works, but trace integration is best
  in async code. AsyncLocalStorage follows `await` and promise chains;
  callbacks scheduled through APIs that do not propagate it (some event
  emitters, native addons) lose the trace context.
- **No `@observe` on plain functions.** TypeScript decorators apply to class
  members only; wrap the function instead: `observe(options)(fn)`.
- **`SpanLevel.ERROR`** does not throw: it just tags the span.
- **No traces in the UI?** Three usual culprits:
  `LANGFUSE_ENABLED=false`, missing public/secret keys, or the process
  exited without flushing. Short-lived scripts and serverless handlers should
  `await` the lifecycle shutdown (or `flushLangfuse()` from `shyftlabs-continuum-ts/llm`)
  before returning.
- **Flushing on exit.** Events are batched and sent in the background. A
  process that ends by itself (the event loop drains) flushes them through a
  `beforeExit` hook. Nothing flushes on `process.exit()`, `SIGINT`/`SIGTERM`
  or when a serverless platform freezes the handler after it returns, so
  flush first: `await shutdownOrchestrator()` (from `shyftlabs-continuum-ts/runtime`) when
  you started with `initializeOrchestrator()`, otherwise
  `await flushLangfuse()` (from `shyftlabs-continuum-ts/llm`) or
  `await getProviderManager().flush()`.

  ```ts
  import { flushLangfuse } from "shyftlabs-continuum-ts/llm";

  process.once("SIGTERM", async () => {
    await flushLangfuse(); // send buffered traces before exiting
    process.exit(0);
  });
  ```
- **`response.traceId` is not the Langfuse trace id** (Python parity). The run's
  trace id comes from `TraceData`, and the Langfuse trace is created without
  it, so the Langfuse UI shows its own id. Look a run up in Langfuse by its
  `run_id` metadata, user or session instead. Python 2.1.0 behaves the same.
