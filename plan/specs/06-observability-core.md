# 06 — observability-core: `src/continuum/observability/**` + `src/continuum/core/**`

Source: shyftlabs/continuum v2.1.0. 21 Python files, 9,321 lines. Every file was read in full for this spec.

Package assumptions (the orchestrator should line these up with the global package map):

| TS package | npm name (working) | Holds | Why |
|---|---|---|---|
| `packages/core` | `@shyftlabs/continuum-core` | `async-context.ts` (new shared primitive), `context.ts`, `background-tasks.ts` | Leaf infra with no SDK deps beyond logging. Logging, security/policy_context and observability all need the ContextVar emulation. |
| `packages/observability` | `@shyftlabs/continuum-observability` | everything under `observability/` | Depends only on core, config, logging, exceptions, utils/secrets and security/policy_context. |
| `packages/runtime` | `@shyftlabs/continuum-runtime` (or the umbrella `continuum` package) | `container.ts`, `health.ts`, `lifecycle.ts`, `core/index.ts` | `container.py` lazily imports llm, memory, session, tools, connectors and system_one. `health.py` and `lifecycle.py` import memory, session, temporal and llm. Putting these three in `@shyftlabs/continuum-core` would create package cycles, so they live in the top-of-graph package and import the others statically. |

---

## 1. Overview

### 1.1 What the group does

**observability/** is the telemetry layer of the SDK:
- **Provider abstraction**: `ObservabilityProvider` (an ABC), `ProviderCapabilities`, a thread-safe `ProviderRegistry`, and `ProviderManager`, which fans every call out to all enabled providers. The manager returns the first non-null result, and a failing provider is logged and skipped.
- **Langfuse implementation**: `LangfuseProvider` wraps `LangfuseClient`, which wraps the Langfuse **v2** Python SDK (`langfuse>=2.57,<3`). Calls use the low-level `trace()/span()/generation()/event()/score()` API and the Stateful*Client objects.
- **Configuration**: `ObservabilityConfig` is a pydantic model. Its defaults are read lazily from `continuum.config.settings` (the `LANGFUSE_*` and `ENVIRONMENT` env vars). It auto-detects Langfuse from the legacy fields when `providers` is empty.
- **Initialization**: `initialize_observability()` creates the providers, registers them globally and wires the `continuum.exceptions` error-reporter hook.
- **Async-safe trace context** (`trace_context.py`): 9 ContextVars, plus `set/restore/clear_trace_context`, `TraceScope`, `SpanScope` (the single chokepoint every span passes through, where truncation and label-aware redaction happen), `truncate_data` (10 KB cap), `traced_operation`, and metadata builders.
- **Tracing object model** (`tracing.py`): `TracingManager`, `Trace`, `Span`, `GenerationSpan`, and the pydantic data models `TraceData`, `SpanData` and `GenerationData`, with the enums `SpanLevel` and `SpanKind`.
- **Decorators** (`decorators.py`): `@observe` (sync, async, sync-generator and async-generator variants), `@trace_tool`, `@trace_agent`, and `ObservationContext`. PolicyDeniedError gets special handling.
- **Error reporting** (`error_reporter.py`): `ErrorReporter` sends errors to providers right away or through a deque(maxlen=1000) queue. It pseudonymises ids, redacts secrets, and runs a bounded atexit flush.
- **Telemetry redaction** (`data_redaction.py`): a label-policy deny gate plus optional secret masking.
- **Metrics** (`metrics.py`): `MetricsCollector` for latency, tokens with a hard-coded cost table, errors and custom metrics, with stats, `report_to_trace` and `report_to_providers`. Exporters cover Prometheus pushgateway, a JSON file, StatsD over UDP, and a composite.

**core/** is the SDK runtime infrastructure:
- `context.py`: a second, independent set of 6 ContextVars plus `ExecutionContext`, `ContextManager`, `ContextScope` and `ContextToken`. The SDK itself barely uses it, but `session/principal.py` and `tests/unit/test_session_ownership.py` reference `core.context._user_id` as a "telemetry id that must NOT be a principal".
- `background_tasks.py`: `BackgroundTaskRegistry` owns fire-and-forget asyncio tasks. It holds strong references, logs failures, and `drain(timeout)` waits for them.
- `container.py`: the DI `Container` and `ContainerConfig`. It lazily builds the LLM, memory, session, Langfuse, tracing-manager, tool-executor and system-one clients, exposes connectors and the background registry, and runs an ordered async shutdown honouring `shared_services_enabled`.
- `health.py`: `HealthCheck` runs concurrent dependency probes with timeouts (redis, qdrant or milvus, langfuse, llm, temporal, session_persistence). It provides `HealthCheckResult`, `OverallHealthResult` and `HealthStatus`.
- `lifecycle.py`: `validate_configuration()`, the `ConfigurationError` dataclass (not the exception of the same name), `OrchestratorLifecycle` (initialize, signal handlers, shutdown callbacks, ordered shutdown), `InitializationResult`, `LifecycleState`, and the global helpers.

### 1.2 Public API (exact `__all__` / exports)

`continuum.observability.__all__` (52 names):
`ObservabilityConfig`, `TracingManager`, `Trace`, `Span`, `GenerationSpan`, `SpanLevel`, `TraceScope`, `SpanScope`, `TraceContextToken`, `get_current_trace_id`, `get_current_trace_client`, `get_current_span_id`, `get_current_span_client`, `get_current_user_id`, `get_current_session_id`, `get_current_agent_name`, `get_current_run_id`, `get_parent_observation_id`, `get_parent_client`, `set_trace_context`, `restore_trace_context`, `clear_trace_context`, `get_trace_metadata`, `build_langfuse_metadata`, `truncate_data`, `traced_operation`, `observe`, `trace_tool`, `trace_agent`, `ObservationContext`, `ErrorReporter`, `ErrorReportingContext`, `get_error_reporter`, `report_error`, `report_exception`, `enable_error_reporting`, `disable_error_reporting`, `flush_errors`, `MetricsCollector`, `get_metrics_collector`, `get_metrics_summary`, `initialize_metrics_collector`, `reset_metrics`, `ObservabilityProvider`, `ProviderCapabilities`, `ProviderManager`, `ProviderRegistry`, `LangfuseProvider`, `get_provider_manager`, `get_provider`, `get_provider_registry`, `register_provider`, `initialize_observability`, `is_initialized`, `reset_initialization`.

`continuum.observability.providers.__all__`: `ObservabilityProvider`, `ProviderCapabilities`, `LangfuseProvider`, `ProviderRegistry`, `get_provider`, `get_provider_registry`, `register_provider`.

Module-level names that are not in `__all__` but are imported by other groups or tests, so they must also be exported (from subpath modules):
- `trace_context`: `MAX_TRACE_DATA_SIZE`, `is_sampling_enabled`, `set_sampling_enabled`.
- `tracing`: `SpanKind`, `TraceData`, `SpanData`, `GenerationData`.
- `metrics`: `LatencyMetric`, `TokenUsageMetric`, `ErrorMetric`, `MetricsExporter`, `PrometheusExporter`, `JSONFileExporter`, `StatsD_Exporter` (keep this exact name and also export the alias `StatsDExporter`), `CompositeExporter`, `export_metrics`.
- `error_reporter`: `_cleanup`, `_CLEANUP_FLUSH_TIMEOUT_SECONDS` (tests), `ErrorReporter._build_error_data` and `_report_via_provider_manager` (tests in test_log_identity).
- `decorators`: `_get_function_input`, `_serialize_output`, `_is_method`, `_record_observe_exception` (tests).
- `data_redaction.__all__ = ["redact_for_telemetry"]`.
- `providers.langfuse_client.LangfuseClient` (used by `connectors/langfuse.py` and type-only by `logging.py`).

`continuum.core.__all__` (16 names): `HealthCheck`, `HealthCheckResult`, `HealthStatus`, `get_health_checker`, `check_all_health`, `ConfigurationError`, `OrchestratorLifecycle`, `get_lifecycle_manager`, `initialize_orchestrator`, `shutdown_orchestrator`, `validate_configuration`, `Container`, `ContainerConfig`, `get_container`, `reset_container`.

These are also exported but not in `core.__all__`: `OverallHealthResult`, `LifecycleState`, `InitializationResult`, `BackgroundTaskRegistry`, and all of `core.context` (`ExecutionContext`, `ContextManager`, `ContextToken`, `ContextScope`, `get_context_manager`, `get_current_context`, `get_trace_id`, `get_span_id`, `get_user_id`, `get_session_id`, `get_run_id`, `get_agent_name`, plus the private vars `_trace_id … _agent_name`).

The root `continuum/__init__.py` re-exports from core: `Container`, `ContainerConfig`, `HealthCheck`, `HealthCheckResult`, `HealthStatus`, `OrchestratorLifecycle`, `check_all_health`, `get_container`, `get_health_checker`, `get_lifecycle_manager`, `initialize_orchestrator`, `reset_container`, `shutdown_orchestrator`, `validate_configuration`.

From observability it re-exports: `ErrorReporter`, `ErrorReportingContext`, `GenerationSpan`, `MetricsCollector`, `ObservabilityConfig`, `Span`, `SpanLevel`, `Trace`, `TracingManager`, `observe`, `report_error`, `report_exception`, `trace_agent`, `trace_tool`.

**Name clash:** the root package exports `ConfigurationError` from `continuum.exceptions` (an exception class), not the `core.lifecycle.ConfigurationError` dataclass. TS rule: `@shyftlabs/continuum-runtime` exports the dataclass as `ConfigurationError` from its `core` subpath and also as the alias `ConfigValidationIssue`. The root barrel keeps the exceptions class.

TS naming: export camelCase functions (`getCurrentTraceId`, `reportError`, `getContainer`, …), and **also** export the snake_case aliases listed above from a `compat` barrel (`@shyftlabs/continuum-observability/compat`, `@shyftlabs/continuum-runtime/compat`) so mechanically ported call sites in other groups work. Classes keep their Python names. Data-shape keys stay snake_case everywhere they reach a wire, dict or JSON (see §3).

### 1.3 Internal dependencies (this group needs these from other groups)

| Python import | Used in | TS source group |
|---|---|---|
| `continuum.logging.get_logger` | every file | logging |
| `continuum.logging.get_log_context` (trace_id, span_id, user_id, session_id from **logging's own** contextvars) | error_reporter | logging |
| `continuum.logging.log_id` (pseudonymising `_Id` wrapper; `str()` → `id#…`) | error_reporter | logging (needs a byte-identical pseudonym algorithm) |
| `continuum.config.settings`, `resolve_milvus_uri` | config, error_reporter, container, health, lifecycle | config |
| `continuum.exceptions.OrchestratorError`, `ErrorSeverity`, `PolicyDeniedError`, `set_error_reporter` | error_reporter, decorators, trace_context, initialization | exceptions |
| `continuum.utils.secrets.redact_dict`, `redact_sensitive_values` | error_reporter, data_redaction | utils |
| `continuum.security.policy_context.resolve_active_policy` | data_redaction | security |
| `continuum.protocols` `ILLMClient`, `IMemoryClient`, `ISessionClient`, `ISystemOneClassifier` | container | protocols |
| lazy: `continuum.llm.LLMClient`, `llm.context_window.get_context_window_manager` | container, health | llm |
| lazy: `continuum.memory` (`MemoryClient`, `MemoryConfig`, `initialize_global_memory`, `get_global_memory_client`, `memory.client.reset_global_memory`) | container, lifecycle | memory |
| lazy: `continuum.session` (`SessionClient`, `SessionConfig`, `initialize_global_session_client`, `get_global_session_client`, `session.client.reset_global_session`, `session.base.BaseSessionProvider`) | container, lifecycle, health | session |
| lazy: `continuum.connectors.registry.all_connectors`, `register_default_connectors` | container | connectors |
| lazy: `continuum.system_one.registry.resolve_classifier` | container | system_one |
| lazy: `continuum.temporal.get_temporal_client`, `get_worker_manager` | lifecycle | temporal |
| type-only: `continuum.tools.ToolExecutor` | container | tools |

**Cycle warnings.**
- `logging.py` imports `LangfuseClient` under TYPE_CHECKING. Use `import type` only.
- `system_one/registry.py` and `agent/*` call `get_container()`, and container imports them back, which is why container lives in `@shyftlabs/continuum-runtime`. Other packages that need the container (agent, system_one, session, tools, memory) must not import `@shyftlabs/continuum-runtime` statically if runtime imports them. Decision: `@shyftlabs/continuum-core` exposes a tiny **container locator** (`setContainerLocator(fn)` / `locateContainer()`). The runtime registers itself on import. Leaf packages call `locateContainer()`, typed against an `IContainer` interface declared in `@shyftlabs/continuum-core`.

### 1.4 Parts other groups depend on

Python import counts across `src/` outside this group:
- `get_container`: 24 imports (agent 21 files, system_one, session, tools, memory).
- `get_provider_manager`: 13 (tools/mcp, tools/util, llm, agent).
- `report_error`: 11.
- `SpanScope` (+`truncate_data`): 10.
- `observe`: 9 (llm/client, agent/execution/*, agent/services/*, tools).
- `get_metrics_collector`: 7.
- `ObservabilityConfig`: 7 (connectors/langfuse, evaluation, llm).
- `TracingManager`: 8 (agent/execution/run_lifecycle, agent/runner, evaluation).
- `get_provider`: 5.
- `LangfuseProvider`: 4.
- `redact_for_telemetry`: 4.
- `initialize_observability`: 3.
- `get_provider_registry`: 2.
- `LangfuseClient`: 2.
- `ObservabilityProvider`: 2.
- `BackgroundTaskRegistry`: 2 (session/client).
- `Container`: 2.
- `Trace`, `SpanLevel`, `get_current_trace_id`, `get_current_span_id`, `ErrorReporter`, `MetricsCollector`, `ObservationContext`, `trace_tool` (tools/executor `@trace_tool(name="execute_tool_calls", tool_type="mcp", capture_output=True)`), `get_lifecycle_manager`, `OrchestratorLifecycle`, `HealthCheck`, `ContextManager`: 1 each.

Dependent files: logging.py, `__init__.py`, connectors/langfuse.py, tools/{util,executor,mcp}.py, llm/{client,callbacks,context_management}.py, memory/{intelligence,providers/mem0}.py, security/policy_context.py (docstring only), system_one/registry.py, session/{client,principal,providers/redis}.py, evaluation/{langfuse_datasets,evaluator_agent}.py, agent/runner.py, agent/trace/recorder.py, agent/handoff/manager.py, agent/services/{memory_service,tool_service,session_service}.py, agent/execution/{handoff_executor,run_lifecycle,executor,run_finalizer,message_builder}.py, agent/workflow/{dag,sequential,reflection,debate,supervised,loop,scatter,planner,router,parallel}.py.

**Therefore the ordering constraint:** WP1 (async-context, core context, background tasks) and WP2/WP3/WP4 (providers, manager, error reporter, trace context) must land before the llm, agent, tools and session groups start porting. WP7/WP8 (container, health, lifecycle) must land **after** llm, memory, session, connectors and system_one have stable interfaces. The container locator in WP1 unblocks them earlier.

---

## 2. File-by-file table

| python path | lines | purpose | target TS path | key classes/functions | Python constructs → TS | external deps → JS | diff | notes/risks |
|---|---|---|---|---|---|---|---|---|
| `core/__init__.py` | 54 | Barrel for health, lifecycle, container | `packages/runtime/src/core/index.ts` (+ `compat.ts` snake aliases) | re-exports, `__all__` (16) | `__all__` → named exports | – | S | Handle the `ConfigurationError` name clash (§1.2). |
| `core/background_tasks.py` | 137 | Fire-and-forget task owner with drain | `packages/core/src/background-tasks.ts` | `BackgroundTaskRegistry(name="background")`: `spawn(coro,*,label)`, `_on_done`, `drain(timeout=None)`, `pending_count`, `__len__` | `asyncio.create_task` → start promise, keep in `Set`; `add_done_callback` → `.then/.catch` (must catch, or Node raises unhandledRejection); `asyncio.wait(timeout)` → `Promise.race([Promise.allSettled(pending), sleep(timeout)])` with `clearTimeout`; `task.set_name` → `label` field; `__len__` → `get size()` + `pendingCount` | – | S | API: `spawn(work: Promise<unknown> \| (() => Promise<unknown>), opts?: {label?: string}): BackgroundTask \| null`. In Node it never returns null: there is no "no running loop" case (§4). A factory is invoked synchronously inside spawn. Optional ctor option `waitUntil?: (p: Promise<unknown>) => void` for Cloudflare/Vercel edge. Log texts stay identical (§3). |
| `core/context.py` | 389 | Second, independent ContextVar set + ExecutionContext | `packages/core/src/context.ts` (+ new `packages/core/src/async-context.ts`) | `ExecutionContext` (dataclass: 6 ids, `metadata`, `created_at`; `to_dict`, `with_span`, `with_agent`), `ContextManager` (`get_current`, `set_context`, `restore_context`, `clear_context`, `context()`, `span_context()`, `agent_context()`), `ContextToken`, `ContextScope` (sync + async CM), `get_context_manager` (double-checked lock singleton), `get_current_context`, `get_trace_id`, `get_span_id`, `get_user_id`, `get_session_id`, `get_run_id`, `get_agent_name` | ContextVar ×6 (names `"trace_id"`, `"span_id"`, `"user_id"`, `"session_id"`, `"run_id"`, `"agent_name"`) → `createContextVar<T>(name, default)` from async-context.ts; `@dataclass` → class with ctor defaults; `threading.Lock` → removed; `with`/`async with` → `scope.enter()/exit()` plus `scope.run(fn)` / `scope.runAsync(fn)`; `datetime.now(UTC).isoformat()` → `pyIsoformat()` helper | – | S | These vars must **not** be shared with trace_context's or logging's vars (separate stores, §3). Export `_userIdVar` etc. for the security tests. `restore_context` **sets** every prior value; it does not do a token reset. |
| `core/container.py` | 727 | DI container + global accessor | `packages/runtime/src/container.ts` | `ContainerConfig` (dataclass), `Container` (lazy props `llm_client`, `memory_client`, `session_client`, `session_provider`, `connectors`, `background_tasks`, `langfuse_client`, `tracing_manager`, `tool_executor`, `system_one_classifier`; `set_*`/`has_*`; `reset`; `async shutdown`; `__aenter__/__aexit__`; `initialize_all`), `get_container(config)`, `reset_container()` | `@property` + double-checked `threading.Lock` → getters with plain flag checks; `TYPE_CHECKING` imports → `import type`; lazy in-function imports → static imports (runtime is top of graph); `asyncio.wait_for(x, 5.0)` → `withTimeout(p, 5000)` helper that throws `TimeoutError`; `hasattr(provider,"close")` → `typeof provider.close === "function"`; async CM → `Symbol.asyncDispose` + `[Symbol.asyncDispose]()` calling shutdown | – (delegates) | M | Shutdown order and the `shared_services_enabled` branches must match exactly (§3.10). The `session_provider` getter inside shutdown **may lazily initialize** the session client; preserve this. `reset()` replaces the BackgroundTaskRegistry. `system_one_classifier` never caches null. Register with the core container locator on module load. |
| `core/health.py` | 731 | Concurrent dependency health checks | `packages/runtime/src/health.ts` | `HealthStatus` (str Enum), `HealthCheckResult`/`OverallHealthResult` (dataclasses + `to_dict`), `HealthCheck` (`_register_default_checks`, `register_check`, `check_all(timeout=10.0)`, `_run_check_with_timeout`, `check_redis`, `check_vector_store`, `check_qdrant`, `check_milvus`, `check_langfuse`, `check_llm`, `check_temporal`, `_check_session_persistence`), `get_health_checker`, `check_all_health` | `str, Enum` → `const HealthStatus = {HEALTHY:"healthy",…} as const` + type; `asyncio.create_task`+`gather(return_exceptions)` → `Promise.allSettled`; `asyncio.wait_for` → race with timer + AbortController passed to the check; `asyncio.to_thread(sync)` → call async JS client directly; `ImportError` branch → `await import()` in try/catch with the same message | redis.asyncio → `ioredis` (`new Redis({host,port,password,db,tls: ssl?{}:undefined, connectTimeout:5000, commandTimeout:5000, lazyConnect:true, maxRetriesPerRequest:0, retryStrategy:()=>null})`, `ping()`, `info("server")` parse `redis_version:`, `quit()`); qdrant_client → `@qdrant/js-client-rest` `new QdrantClient({host,port,apiKey,timeout:5000}).getCollections()` → `.collections.length`; pymilvus → `@zilliz/milvus2-sdk-node` `new MilvusClient({address: uri, token})`, `showCollections()` → `data.length`, `closeConnection()`; langfuse auth → fetch `GET {host}/api/public/projects` Basic auth (§4); temporalio → `@temporalio/client` `Connection.connect({address: host})` + `connection.close()` | M | Check-key registration depends on `settings.vector_store_provider` (`"milvus"` is the default → key `milvus`). Message strings are verbatim (§3.9). `_check_session_persistence` must observe and never initialize (`has_session_client()` guard). |
| `core/lifecycle.py` | 814 | Config validation, init/shutdown orchestration, signals | `packages/runtime/src/lifecycle.ts` | `ConfigurationError` (dataclass `field`, `message`, `severity="error"`, `__str__`), `validate_configuration()`, `LifecycleState`, `InitializationResult` (+`to_dict`), `OrchestratorLifecycle` (`state`, `is_running`, `register_shutdown_callback`, `initialize`, `_initialize_clients`, `_log_service_configurations`, `_setup_signal_handlers`, `_signal_handler`, `_sync_shutdown`, `shutdown`, `_shutdown_clients`, `get_health`, async CM), `get_lifecycle_manager(...)`, `initialize_orchestrator(...)`, `shutdown_orchestrator()` | `loop.add_signal_handler(SIGTERM/SIGINT)` → `process.on` (guarded for Deno/Bun/edge); `atexit.register(_sync_shutdown)` fallback → `process.once("beforeExit")`; `asyncio.Event` (created, never used) → drop the field, keep a comment; `except (KeyboardInterrupt, SystemExit): raise` → no JS equivalent (§4); `threading.Lock` → none (state is changed synchronously before the first await) | temporal (via temporal group), memory/session globals | M | Emoji log lines are verbatim (`❌ Config: %s`, `⚠️ Config: %s`, `✓ …`, `📊 Service Configurations:`, `💾`, `💬`, `📈`, `🤖`). test_issue03 checks the *source* contains "KeyboardInterrupt"/"SystemExit"; port it as a comment-presence check or drop it (§5). |
| `observability/__init__.py` | 151 | Barrel | `packages/observability/src/index.ts` (+ `compat.ts`) | `__all__` (52) | – | – | S | Import order matters in Python only for side effects: importing `error_reporter` registers the atexit `_cleanup`. TS: the `error-reporter.ts` module top level registers the `beforeExit` hook once, guarded by `typeof process`. |
| `observability/config.py` | 163 | Observability settings model | `packages/observability/src/config.ts` | `ObservabilityConfig` (fields `providers`, `provider_configs`, `enabled`, `public_key`, `secret_key`, `host`, `sample_rate` (ge 0, le 1), `flush_interval`, `flush_at`, `debug`, `release`, `environment`, `default_tags`, `default_metadata`; `is_configured()`, `get_provider_config(name)`, `to_langfuse_kwargs()`, `to_dict()`) | pydantic `BaseModel` + `Field(default_factory=lambda: settings.x)` → zod object with `.default(() => settings.x)` (evaluated per construction) and `.strip()` (pydantic ignores extras); class wrapper `new ObservabilityConfig(input?)` that parses and throws `ZodError` (as pydantic `ValidationError` does); `model_dump(exclude_none=True)` → drop `null`/`undefined` keys | pydantic → zod | S | Keep field names snake_case (the constructor accepts the same dict that Python provider_configs use). `to_langfuse_kwargs` → JS SDK option names (§4.2). |
| `observability/data_redaction.py` | 62 | Label-policy deny + secret masking for telemetry | `packages/observability/src/data-redaction.ts` | `redact_for_telemetry(data,*,policy_store,subject,labels,mask_secrets=True)` | kw-only args → options object; `sorted(set)` → `[...labels].sort()` (code-unit sort equals Python sort for ASCII labels) | – | S | Placeholder text must be exact (§3.4). Subjects are a list when labels exist, otherwise a bare string. |
| `observability/decorators.py` | 711 | `@observe`, `@trace_tool`, `@trace_agent`, ObservationContext | `packages/observability/src/decorators.ts` | `_record_observe_exception`, `_is_method`, `_get_function_input`, `_serialize_output`, `observe(...)`, `trace_tool(...)`, `trace_agent(...)`, `ObservationContext` | decorators → higher-order functions `observe(opts)(fn)` **plus** TS-5 standard method decorators (`@observe()` on class methods via `(value, context: ClassMethodDecoratorContext)`); `inspect.signature().bind().apply_defaults()` → `opts.argNames` / `opts.inputMapper` (§4.4); `inspect.isasyncgenfunction/iscoroutinefunction/isgeneratorfunction` → `fn.constructor.name` check (`AsyncGeneratorFunction`, `GeneratorFunction`) plus runtime thenable detection for async (§4.4); `functools.wraps` → `Object.defineProperty(wrapper,"name",{value: fn.name})` + copy `length`; `ParamSpec` generics → `<A extends unknown[], R>(fn:(...a:A)=>R)=>(...a:A)=>R` | – | L | The sync/async asymmetries of `trace_agent` must be preserved (§3.6). `manager` params are accepted and ignored. In JS `self` is never in the args (receiver is `this`), so "drop self" is satisfied by construction; keep `_isMethod`/`_getFunctionInput` for API and test parity. |
| `observability/error_reporter.py` | 552 | Central error → provider reporting | `packages/observability/src/error-reporter.ts` | module state `_error_queue` (deque maxlen 1000), `_reporter_enabled`, `_reporter_initialized` (unused), `_flush_timer` (unused); `ErrorReporter(auto_flush_interval=5.0)` (`is_enabled`, `report`, `_build_error_data`, `_report_immediate`, `_report_via_provider_manager`, `_queue_error`, `flush`); `get_error_reporter`, `report_error`, `report_exception`, `enable_error_reporting`, `disable_error_reporting`, `flush_errors`, `_CLEANUP_FLUSH_TIMEOUT_SECONDS=5.0`, `_cleanup`, `atexit.register(_cleanup)`, `ErrorReportingContext` | `deque(maxlen)` → array with `shift()` when length > 1000 (drop oldest); `threading.Lock` → none; `traceback.format_exc()` → `err.stack` (§4); `sys.exc_info()` in `report_exception` → API takes the error explicitly: `reportException(context, err, opts)` (§4); daemon thread + bounded join → `Promise.race([flushErrors(), sleep(5000)])` with `timer.unref()`; `atexit` → `process.once("beforeExit", …)`; CM `__exit__` returning suppress-bool → `ctx.run(fn)` / `ctx.runSync(fn)` that rethrow unless `reraise=false` | – | M | Event and trace naming, metadata keys and pseudonymisation must be exact (§3.5). `flush()` becomes `async flush(): Promise<void>` because provider flush is async in JS; `flush_errors()` returns a Promise. |
| `observability/initialization.py` | 175 | Builds and registers providers from config | `packages/observability/src/initialization.ts` | `_initialized` global, `initialize_observability(config=None)`, `_determine_providers`, `_create_provider`, `is_initialized`, `reset_initialization` | `type[ObservabilityProvider]` map → `Record<string, new (name, config) => ObservabilityProvider>`; swallowed `try: from continuum.exceptions import set_error_reporter` → static import in try/catch | – | S | Bug to preserve: for `"langfuse"` the **whole ObservabilityConfig** is passed, not `provider_configs["langfuse"]`. Explicit langfuse provider_configs only gate `is_configured()`. Flag it with a `// parity:` comment. |
| `observability/metrics.py` | 1190 | Metrics collector + exporters | `packages/observability/src/metrics.ts` (collector, globals) + `packages/observability/src/metrics-exporters.ts` (exporters; Node-only bits behind dynamic `import("node:dgram")`/`import("node:fs/promises")`) | `LatencyMetric` (`stop`), `TokenUsageMetric` (`cost_estimate` w/ PRICING), `ErrorMetric`, `MetricsCollector` (`reset`, `track_latency` CM, `record_latency`, `track_tokens`, `track_error`, `record_metric`, `increment`, `get_latency_stats`, `get_token_stats`, `get_error_stats`, `get_summary`, `report_to_trace`, `report_to_providers`, `track_latency_async`), `get_metrics_collector`, `initialize_metrics_collector`, `reset_metrics`, `get_metrics_summary`, `MetricsExporter`, `PrometheusExporter`, `JSONFileExporter`, `StatsD_Exporter`, `CompositeExporter`, `export_metrics` | `@contextmanager`/`@asynccontextmanager` → `trackLatency(name, fn, metadata?)` (sync or async fn; append in `finally`) **and** `startLatency(name, metadata?) → LatencyMetric` (call `.stop()` then `collector.addLatency(m)`; this split is a JS convenience). `time.perf_counter()` → `performance.now()/1000` (keep **seconds** in `start_time`/`end_time`, `duration_ms` = diff×1000). `asyncio.gather(return_exceptions)` → `Promise.allSettled`. `NotImplementedError` → abstract method that throws `Error("Subclasses must implement export()")` | aiohttp → `fetch` (Basic auth header `Basic base64(user:pass)`); `socket` UDP → `node:dgram` `createSocket("udp4").send()`; `pathlib`/`open` → `node:fs/promises` `mkdir({recursive:true})`, `readFile`, `writeFile` | M | Number formatting needs Python-parity helpers (`pyFixed`, `pyRound`, `pyFloatStr`) (§3.7). The PRICING insertion order bug (`gpt-4o` matches `gpt-4o-mini`) must be preserved. |
| `observability/provider_manager.py` | 468 | Fan-out to all enabled providers | `packages/observability/src/provider-manager.ts` | `ProviderManager(registry=None)`: `is_enabled`, `supports_feature`, `trace`, `span`, `generation`, `event`, `score`, `flush`, `shutdown`, `create_prompt`, `get_prompt`, `create_dataset`, `get_dataset`, `create_dataset_item`; `get_provider_manager()` (unlocked singleton) | kw-only params → single options object with snake_case keys (`{trace_id, parent_observation_id, name, …}`), matching Python kwargs, so cross-group call sites port mechanically; `logger.warning(..., exc_info=True)` → `logger.warn(msg, {err})` | – | S | Semantics to keep: `trace/span/generation/event/score/create_*` call **every** capable provider and return the first non-null; `get_prompt/get_dataset` return the first non-null and stop. `flush` → enabled providers only; `shutdown` → **all** registered providers. In TS, `flush()` is `Promise<void>` (awaits each provider's flushAsync sequentially, with errors caught per provider); `shutdown()` is `Promise<void>`. |
| `observability/providers/__init__.py` | 27 | Barrel | `packages/observability/src/providers/index.ts` | `__all__` (7) | – | – | S | – |
| `observability/providers/base.py` | 365 | Provider ABC + capabilities enum | `packages/observability/src/providers/base.ts` | `ProviderCapabilities` (11 values), `ObservabilityProvider` (`name`, `config`, `_enabled`, `is_enabled`, `enable`, `disable`; abstract `supports_feature`, `trace`, `span`, `generation`, `event`, `score`, `flush`, `shutdown`; default `create_prompt`, `get_prompt`, `create_dataset`, `get_dataset`, `create_dataset_item` → null + debug log when unsupported) | `ABC` + `@abstractmethod` → `abstract class`; `str, Enum` → const object + union type | – | S | Prompt/dataset methods are `async` in TS (the JS SDK is async there), returning `Promise<unknown \| null>`. trace/span/generation/event/score stay sync (the JS SDK enqueues synchronously). `flush()`/`shutdown()` return `Promise<void>`. |
| `observability/providers/langfuse.py` | 320 | ObservabilityProvider over LangfuseClient | `packages/observability/src/providers/langfuse.ts` | `LangfuseProvider(name="langfuse", config=None)`: `is_enabled`, `enable`, `disable`, `supports_feature` (all except STREAMING), `trace…create_dataset_item`, `flush`, `shutdown`, `client` | `isinstance(config, ObservabilityConfig)` → `instanceof`; failing `ObservabilityConfig(**config)` → catch, warn `"Failed to create ObservabilityConfig from dict: %s"`, use defaults | – | S | `super().__init__(name, config)` stores the raw config (it may be the ObservabilityConfig instance); keep that. `_enabled = client.is_enabled` at construction; `is_enabled = _enabled && client.is_enabled`. |
| `observability/providers/langfuse_client.py` | 413 | Thin safe wrapper over the Langfuse SDK | `packages/observability/src/providers/langfuse-client.ts` | `LangfuseClient(config=None, auto_initialize=True)`: `config`, `client`, `is_enabled`, `initialize()`, `should_sample()`, `trace`, `span`, `generation`, `score`, `event`, `create_prompt`, `get_prompt`, `create_dataset`, `get_dataset`, `create_dataset_item`, `flush`, `shutdown`, `auth_check` | lazy `from langfuse import Langfuse` → `await import("langfuse")` is impossible in a sync ctor, so use a static import with the dependency marked optional (`peerDependenciesMeta.optional`) and a top-level guarded `createRequire`/`import()` cached promise. Decision: `initialize()` stays **sync** using a module-level `LangfuseCtor` resolved at package load via `try { await import("langfuse") }` in an `ensureLangfuseLoaded()` that `initializeObservability` awaits (§4.2). `random.random()` → `Math.random()` | langfuse (py v2) → `langfuse` npm ^3.x (the legacy low-level, edge-compatible client; **not** the OTel `@langfuse/tracing` v4) | M | Init semantics: not configured → `_initialized=true`, returns false; package missing → `_initialized=true` (no retry); other error → stays uninitialized (retryable). Never log keys (test_log_canary). Merging of default tags and metadata is described in §3.3. |
| `observability/trace_context.py` | 686 | Async-safe trace context + SpanScope + truncation | `packages/observability/src/trace-context.ts` | 9 ContextVars (`observability_trace_id`, `observability_trace_client`, `observability_span_id`, `observability_span_client`, `observability_user_id`, `observability_session_id`, `observability_agent_name`, `observability_run_id`, `observability_sampling` default True), `MAX_TRACE_DATA_SIZE=10240`, `TraceContextToken`, getters, `is_sampling_enabled`, `get_parent_observation_id`, `get_parent_client`, `set_trace_context`, `restore_trace_context`, `clear_trace_context`, `set_sampling_enabled`, `TraceScope`, `SpanScope` (`_create_span`, `_end_span`, `set_output`, `set_error`, `add_metadata`, `_span_error`), `truncate_data`, `get_trace_metadata`, `build_langfuse_metadata`, `traced_operation` | `ContextVar.set()` → `Token` / `.reset(token)` → `createContextVar` (§4.1); `with`/`async with` → `.enter()/.exit(err?)` + `run(fn)`/`runAsync(fn)`; `json.dumps(default=str)` → `pyJsonDumps(data, {default: pyStr})` helper (§3.2); `uuid.uuid4()` → `crypto.randomUUID()`; `time.time()` → `Date.now()/1000` | – | L | `truncate_data` must reproduce the Python length measurement (Python separators `", "`/`": "`, `ensure_ascii`) and return the **round-tripped** value (§3.2). `set_trace_context` creates a token for **all 8 vars**, re-setting unchanged vars to their current value. |
| `observability/tracing.py` | 1005 | Trace/Span/Generation wrappers + TracingManager | `packages/observability/src/tracing.ts` | `SpanLevel`, `SpanKind`, `TraceData`, `SpanData`, `GenerationData` (pydantic), `Span` (`id`, `name`, `update`, `end`, `span`, `generation`, `event`, `score`), `GenerationSpan` (`update`, `end`, `score`), `Trace` (`id`, `name`, `langfuse_trace`, `update`, `span`, `generation`, `event`, `score`, `get_trace_url`), `TracingManager` (`_get_provider_manager`, `_current_trace`, `_current_span`, `create_trace(..., force=False)`, `trace()` CM, `span()` CM, `get_current_trace`, `get_current_span`, `flush`, `shutdown`) | pydantic models → zod schemas + plain classes (`id` default `randomUUID()`, `start_time` default `new Date()`); `@contextmanager trace()/span()` → `traceScope(name, opts, fn)` / `spanScope(name, opts, fn)` that run `fn(trace)` inside the scope (sync or async), plus `enterTrace()/exitTrace()` low-level pairs for imperative callers | langfuse Stateful*Client → `LangfuseTraceClient` / `LangfuseSpanClient` / `LangfuseGenerationClient` from `langfuse` npm | M | Snake → camel argument mapping at the SDK boundary (§4.2). `create_trace` may return `null` (typed `Trace \| null`). `trace()` leaks the create_trace context set (§3.6). Python `Trace` objects keep snake_case `.update({user_id,…})` options. |

Total: 21 files.

Shared helpers to create in this group (a new file, not a Python port), consumed by observability, runtime and other groups. Location: `packages/core/src/py-compat.ts`.
- `pyIsoformat(d: Date): string` gives Python `datetime.now(UTC).isoformat()` output: `YYYY-MM-DDTHH:MM:SS.ffffff+00:00`, padding milliseconds with `000` microseconds. When microsecond = 0, Python omits the fraction entirely. Emulate this: with ms precision the fraction is omitted only when ms == 0.
- `pyRound(x, nd)`: Python `round()`, half-even on exact ties; everything else equals `Number(x.toFixed(nd))`.
- `pyFixed(x, nd)` gives Python `f"{x:.{nd}f}"`.
- `pyFloatStr(x)` gives Python `str(float)`: integers get `".0"`, `1e16`+ uses exponent form `1e+16`, and `repr` shortest digits match JS for non-integers.
- `pyJsonDumps(value, {indent?, default?, ensureAscii=true})` emits Python `json.dumps` output byte for byte: separators `", "`/`": "` (or `","`/`": "` with indent), `NaN`/`Infinity` literals, `\uXXXX` escapes for non-ASCII (surrogate pairs as two escapes), and floats via `pyFloatStr` **only when the source was a float**. JS cannot tell `1.0` from `1`, so integers render without `.0`. This is a documented tolerance: the length can differ by 2 bytes per integral float.
- `pyStr(obj)` is the default renderer for non-JSON values. For a class instance: `<${ctor.name} object at 0x${hex(stableId)}>` (WeakMap counter). For Map/Set: `String(...)`. For bigint: `toString()`. For Date: `pyIsoformat` with a space separator (Python `str(datetime)` uses a space). For Error: `err.message`. For functions: `<function ${name} at 0x…>`.
- `withTimeout<T>(p, ms): Promise<T>` throws `new TimeoutError()` (a class with `name = "TimeoutError"`).

---

## 3. Behaviour that must be preserved exactly

### 3.1 Context variables (three independent stores)

There are **three** distinct sets of context state. They must never be unified, because unifying them changes security behaviour: `core.context._user_id` must not satisfy principal checks (`tests/unit/test_session_ownership.py::test_the_telemetry_user_id_is_not_a_principal`).
1. **`core/context.py`**: `trace_id`, `span_id`, `user_id`, `session_id`, `run_id`, `agent_name` (defaults None).
2. **`observability/trace_context.py`**: `observability_trace_id`, `observability_trace_client`, `observability_span_id`, `observability_span_client`, `observability_user_id`, `observability_session_id`, `observability_agent_name`, `observability_run_id` (defaults None), and `observability_sampling` (default **True**).
3. **logging's** `get_log_context()` vars (owned by the logging group). The error reporter reads *these*, not trace_context's.

Semantics:
- `set_trace_context(...)` takes a token for every one of the 8 vars. A var whose argument is `None` is re-set to its current value, so you **cannot** clear a single var by passing None. `restore_trace_context(token)` resets all 8 tokens. `clear_trace_context()` sets all 8 to None but leaves sampling alone.
- Imperative `set_trace_context` without a restore persists for the rest of the current async flow, i.e. subsequent awaits in the same function and its callees. Agent-group tests do `set_trace_context(trace_id="parent-trace")`, then `await RunLifecycle().end_trace(...)`, then assert `get_current_trace_id() == "parent-trace"` (test_workflow_trace_grouping). Children started via `asyncio.create_task`/`gather` get a **copy**: their sets do not leak to the parent.
- `get_parent_observation_id()` returns span_id if truthy, else trace_id. `get_parent_client()` returns span_client if truthy, else trace_client.
- `ContextManager.set_context` only sets non-None args, and its token stores the *prior values*. `restore_context` sets them back (it is not a token reset). `get_current()` returns a **new** ExecutionContext with empty `metadata` and a new `created_at`.
- `TraceScope.__exit__` restores only if a token exists. `ContextScope.__enter__` returns `manager.get_current()`.

### 3.2 `truncate_data(data, max_size=10240)` (tested; wire-relevant)

1. `None` → `None`.
2. `json_str = json.dumps(data, default=str)`. Python default separators are `", "` and `": "`, `ensure_ascii=True` and `allow_nan=True`. Non-JSON objects go through `str()`.
3. If `len(json_str) <= max_size`, return `json.loads(json_str)`: the **round-tripped** value, never the original. Tuples become lists, non-str keys become str (Python keys int/float/bool/None become `"1"`, `"true"`, `"null"`), and live objects become their repr string.
4. Otherwise return `{"_truncated": True, "_original_size": len(json_str), "preview": json_str[: max_size - 50] + "...[TRUNCATED]"}`.
5. On `TypeError`/`ValueError` (e.g. a tuple key, which is a TypeError, or a circular reference, which is a ValueError), fall back to `str(data)`. If `len <= max_size`, return that string, else `str_data[: max_size - 20] + "...[TRUNCATED]"`.

TS: implement with `pyJsonDumps` + `JSON.parse`. A circular object → JSON fallback to `pyStr(data)`. The test asserting `"Live object at" in out["self"]` requires `pyStr` for class instances to contain `"<Live object at 0x"`. JS has no tuple keys, so port `test_unencodable_data_still_falls_back_to_a_string` using a circular reference.

### 3.3 Langfuse client behaviour

- `should_sample()` is `random() < sample_rate` and is applied **only in `trace()`**. Spans, generations, events and scores are not sampled. When a trace is not sampled it returns None, so downstream spans go through the "no parent client" path.
- In `trace()`: `all_tags = default_tags + tags`, passed as `None` if empty. `all_metadata = {**default_metadata, "environment": config.environment, **metadata}` (caller metadata wins). `release = config.release`. `public` is passed through.
- Every SDK call is wrapped. On exception it logs a warning `"Failed to create trace: %s"` (likewise span, generation, score, event, prompt, `"Failed to get prompt"`, dataset, `"Failed to get dataset"`, dataset item) and returns None.
- `shutdown()`: flush, then client.shutdown (logs info `"Langfuse client shutdown complete"`), then `_client=None` and `_initialized=False`. Re-initialization is possible afterwards.
- Info log when unconfigured: `"Langfuse not configured. Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY."`. When the package is missing it logs an error: `"Langfuse package not installed. Run: pip install langfuse"` (TS: `"... Run: npm install langfuse"`). The debug log on init carries only `host`, `environment` and `sample_rate`, **never keys** (pinned by test_log_canary).
- `ObservabilityConfig.is_configured()`: if `providers` is non-empty, true when any `get_provider_config(p)` is non-null; else `enabled and public_key and secret_key`. `get_provider_config("langfuse")` builds a 12-key dict from the top-level fields and returns it only if enabled, public_key and secret_key are all truthy.
- `to_langfuse_kwargs()` = `{host, flush_interval, flush_at, debug}` plus `public_key`, `secret_key` and `release` only when truthy.

### 3.4 Redaction strings (exact)

- Label deny: `{"_redacted": "restricted by data-label policy"}`. With a policy name it becomes `"restricted by data-label policy '<name>'"` (single quotes, leading space).
- `decision = store.check(subjects, "telemetry")`, where `subjects = [subject, *sorted(labels)]` if labels exist, else `subject` (a bare string). The deny gate runs only when both the effective store and subject are non-None.
- `mask_secrets=True` with a dict → `redact_dict(data)`. Non-dicts pass through.
- SpanScope input: `redact_for_telemetry(truncate_data(input), mask_secrets=False)`. This runs inside the try, so an exception skips span creation with warning `"Failed to create span '%s': %s"`.
- `SpanScope.set_output`: `redact_for_telemetry(output, mask_secrets=False)`. On any exception, output becomes `{"_redacted": "redaction error"}`.
- Output passed to `end()` is `truncate_data(self._output)`.

### 3.5 Error reporter wire format (exact)

`_build_error_data` builds:
- `timestamp` (isoformat UTC) and `environment` (settings.environment).
- For OrchestratorError: `error_type` (class name), `error_code`, `message` (`redact_sensitive_values`), `category` (`.value`), `severity` (`.value`), `context_data` (`redact_dict(context)` or `{}`), and `original_error` = `{type, message(redacted)}` if present. trace_id and span_id fall back to `error.trace_id`/`error.span_id` **after** the explicit argument and log-context fallbacks.
- For other exceptions: `error_type`, `error_code="UNKNOWN_ERROR"`, `message` (redacted str), `category="unknown"`, `severity="high"`.
- `traceback` (see §4).
- Optional keys only when truthy: `context`, `trace_id`, `span_id`, `user_id`, `session_id`, `metadata`.
- ID resolution order: explicit argument, then `get_log_context()`, then (for trace/span) the OrchestratorError attributes.

`report()`: returns immediately if `_reporter_enabled` is false. The default for `immediate` is severity ∈ {HIGH, CRITICAL} for OrchestratorError and `True` otherwise. Non-immediate errors go into the queue (maxlen 1000, oldest dropped).

`_report_via_provider_manager`:
- `event_name = f"error.{context}.{error_type}"` if context, else `f"error.{error_type}"`.
- `metadata = {error_code, category, severity, environment, timestamp}`, plus `context_data` and `original_error` if truthy, plus `redact_dict(metadata)` merged in at the top level (this can overwrite earlier keys).
- `input = {message, traceback}`.
- With trace_id: `manager.event(trace_id=…, name=event_name, input, metadata, level="ERROR")`. No user or session is passed.
- Without trace_id: `manager.trace(name=f"error-{error_code or 'unknown'}", user_id=str(log_id(u)) if u else None, session_id=str(log_id(s)) if s else None, input, metadata, tags=["error", category or "unknown"])`. Then, if the result has `.event`, call `trace.event(name=event_name, input, metadata, level="ERROR")`. The pseudonym must start with `id#` and equal the logging rendering (test_log_identity).
- Note: `error_data.get('error_code', 'unknown')` yields `"UNKNOWN_ERROR"` for plain exceptions, so the trace name is `error-UNKNOWN_ERROR`.

Other rules:
- `_report_immediate` swallows all exceptions. `report_error()` returns early for `PolicyDeniedError` (the single chokepoint).
- `flush()` drains the queue, reports each item immediately, then calls `manager.flush()` (exceptions swallowed).
- `ErrorReportingContext` reports any exception (including PolicyDenied, which report_error then drops) and suppresses it only when `reraise=False`.
- `report_exception(context, …)` passes no `session_id`.
- `_cleanup`: bounded at 5.0 s and swallows everything.

### 3.6 Span, trace and decorator semantics (subtle; preserve, including the quirks)

**SpanScope._create_span**
- Generates `span_id = uuid4`, `start_time = time.time()`.
- If a parent client exists: `parent.span(id=span_id, name, input, metadata, level)`, then set context (span_id, span_client).
- Else, if there is no trace_id: debug log `"Skipping span '%s' - no trace context exists yet. …"` and no span. **Never create a trace here.**
- Else, if the manager is enabled: `manager.span(trace_id, parent_observation_id=get_parent_observation_id(), name, input, metadata, level)` **without an id**. The context span_id therefore differs from the provider's span id. Preserve this. Context is set only if the result is non-null.

**SpanScope._end_span(error)**
- If there is no client: restore the token if present and return.
- Otherwise `latency_ms = round((now - start) * 1000, 2)`. If the client has `end`, call `end(output=truncate(output), metadata={**metadata, "latency_ms": …}, level="ERROR" if error else self.level, status_message=str(error) if error else None)`. Otherwise, if it has `update`, call it with the same arguments.
- Exceptions are logged as `"Failed to end span '%s': %s"`. The token is always restored.
- `set_error()` stores `_error` but `_end_span` **ignores it**. A PolicyDeniedError propagating out is **not** treated as an error (`_span_error` returns None), so the span flushes at its own level (WARNING when set by observe).

**`_record_observe_exception`**
- Always `add_metadata("error_type", type(e).__name__)`.
- PolicyDenied: `span.level = "WARNING"`, metadata `policy_denied=True` and `denial=str(e)`, no report.
- Otherwise: `span.set_error(str(e))` and `report_error(e, context=f"observe.{span_name}", trace_id=get_current_trace_id())`.

**observe**
- `span_name = name or func.__name__`.
- Input is `truncate_data(_get_function_input(...))`. Failures are caught with debug log `"Failed to capture input: %s"`.
- Output is `span.set_output(truncate_data(_serialize_output(result)))`.
- Generator variants collect every item and set the output only if `capture_output and collected`. The span stays open for the whole iteration.
- Level: `level.value if SpanLevel else level`. Metadata: `metadata or {}`.

**`_serialize_output`**
- None → None. str/int/float/bool pass through. list/tuple → the first 100 items recursively. dict → the first 50 items recursively. `model_dump()` if present. Otherwise the non-underscore entries of `__dict__` (shallow). Otherwise `str(x)[:1000]`.
- TS: `toJSON()` stands in for model_dump (zod-validated classes should expose `toJSON`). Class instances → own enumerable props not starting with `_` (shallow). Functions and symbols → `String(x).slice(0,1000)`.

**`_is_method`**: the qualname has more than one part and `parts[-2] != "<locals>"`. **`_get_function_input`** drops param 0 only when it is named `self`/`cls` **and** `_is_method`.

**trace_tool**: `observe(name, capture_input, capture_output, metadata={"tool_type": tool_type, **metadata}, level=DEFAULT)`.

**trace_agent: sync path**
- If `create_new_trace and not existing_trace_id`:
  - `user_id = kwargs.get("user_id") or input_data.get("user_id")`; same for session.
  - If the manager is enabled: `trace = manager.trace(name=trace_name, user_id, session_id, input=input_data, metadata={"agent_type": agent_type, **metadata})`. If a trace is returned: `set_trace_context(trace_id=trace.id, trace_client=get_current_trace_client(), user_id, session_id)`. **Bug to preserve:** this is the *existing* client, not the new trace, and the context is never restored.
  - Run the function. On success with capture_output: `trace.update(output=_serialize_output(result))`, not truncated.
  - On exception: `trace.update(metadata={**agent_metadata, ("policy_denied" if denied else "error"): str(e), "error_type": …})`. If not denied: `report_error(e, context=f"agent.{trace_name}", trace_id=trace.id or None, user_id=user_id)`. Re-raise.
  - `finally`: `get_provider_manager().flush()`, swallowed.
- elif `existing_trace_id`: `SpanScope(f"agent.{trace_name}", input, metadata=agent_metadata)`, using the default level. On exception: `span.set_error`, `add_metadata("error_type")`, `report_error(e, context=f"agent.{trace_name}", trace_id=existing)`, re-raise.
- else: warning `"@trace_agent on '%s' called without trace context. Skipping trace creation (use create_new_trace=True to create trace). Function will execute without tracing."`, then run untraced.

**trace_agent: async path (different from sync!)**
- If `existing_trace_id and not create_new_trace`: the span path, same as sync.
- Otherwise (no trace, **or** create_new_trace even when a trace exists) a new trace is created via the manager if it is enabled. **No context is set.** It is created even without `create_new_trace`, which is different from sync.
- On exception: `trace.update(metadata={…, "error": str(e), "error_type"})` (there is no policy_denied key on this path), then `report_error(e, context=f"agent.{trace_name}", trace_id, user_id)`.
- `finally`: flush.
- Only `iscoroutinefunction` is checked. Generators fall into the sync wrapper.

**ObservationContext**
- On enter: `TracingManager()` is used if no manager was given. `parent = current_span or current_trace`. If a parent exists, `parent.span(name, input=self._input (None at enter), metadata=self._metadata)`.
- `set_input`, `add_metadata` and `set_level` call `span.update`. `set_error` merges `error` and `error_type` into the metadata and calls `update(level=ERROR, status_message, metadata)`.
- On exit with an exception: `end(output, level=ERROR, status_message=str(exc), metadata={**md, "error_type": exc_type.__name__})`. Otherwise `end(output, metadata)`.

**TracingManager**
- `_current_trace` exists only if both trace_client and trace_id are truthy. It wraps them as `Trace(client, TraceData(id=trace_id, name="context-trace"))`. `_current_span` works the same way, with `name="context-span"`.
- `create_trace(force=False)`, when a trace id already exists in context:
  - log the warning `"Attempted to create trace '%s' but trace %s already exists in context. Returning existing trace context. Use force=True to override."`;
  - if a client exists, return `Trace(existing_client, TraceData(name=name, user_id=user_id or ctx_user, session_id=session_id or ctx_session, …))`. **This gets a new uuid id, not the context id.**
  - otherwise **return None**.
- On the normal path: `TraceData` (new uuid id) and `manager.trace(name, user_id, session_id, input, metadata, tags, version, public)`. The TraceData id is **not passed** to the provider, so the context trace_id is not the Langfuse trace id. `release` is accepted but not passed. Then `set_trace_context(trace_id=data.id, trace_client=lf, user_id, session_id)` is called **without restore**.
- `trace()` CM: `create_trace(...)`, then `TraceScope(trace_id=trace.id, trace_client=trace._langfuse_trace, user_id, session_id)`. On exception: `trace.update(metadata={"error","error_type"})` and `trace.event(name="error", output={"error": str(e), "type": name}, level=ERROR)`, then re-raise. On exit, the context returns to the post-create_trace state, so the create_trace context leaks. If create_trace returned None, `trace.id` raises AttributeError (TS: TypeError).
- `span()` CM:
  - `parent = _current_span or _current_trace`.
  - No parent → a dummy `Span(None, data)` and no context change.
  - Otherwise `parent.span(name, input, metadata, level)` and set the context (span.id, span._langfuse_span). Here the Span data id **is** passed as the Langfuse `id`.
  - On exception: `span.end(metadata={error, error_type}, level=ERROR, status_message)`, re-raise.
  - `finally`: `span.end()` if `end_time` is None, then restore.

**Span/Trace/GenerationSpan update and end**
- Only truthy or non-None values are applied locally. `metadata` is merged with dict.update, and trace `tags` are *extended*.
- The SDK receives the raw args, with `level.value` or None.
- Generation `usage` is built only if any of the prompt, completion or total token counts is truthy. Keys are `prompt_tokens`, `completion_tokens` and `total_tokens`, with Nones removed.
- `Trace.get_trace_url()` returns None on error.

**traced_operation**
- Input is `{"args": str(args)[:500], "kwargs": {k: str(v)[:200]}}`.
- Name is `name or f"{module}.{func.__name__}"`. TS: `name ?? fn.name`, because there is no module.

### 3.7 Metrics (exact numbers and strings)

**Pricing**
- PRICING is per token, in insertion order: gpt-4o (2.5e-6, 1e-5), gpt-4o-mini (1.5e-7, 6e-7), gpt-4o-turbo (2.5e-6, 1e-5), gpt-3.5-turbo (5e-7, 1.5e-6), gemini-2.5-pro (1.25e-6, 5e-6), gemini-2.5-flash (1e-7, 4e-7), gemini-2.5-flash-lite (1e-7, 4e-7), claude-haiku-4.5 (1e-6, 5e-6), claude-sonnet-4.5 (3e-6, 1.5e-5), claude-opus-4.5 (1.5e-5, 7.5e-5).
- Matching uses `model.lower().split("/")[-1]` and takes the **first key that is a substring** of it, so `gpt-4o-mini` gets gpt-4o pricing. `cost = prompt*in + completion*out`. Returns `None` unless the total is > 0.

**`get_latency_stats(name)`**
- Filters by name only if name is truthy.
- `{"count":0}` if there are no latencies. `{"count": len(latencies)}` if none has a duration.
- Otherwise `{count: n, mean_ms: sum/n, min_ms, max_ms, p50_ms: s[n//2], p95_ms: s[int(n*0.95)] if n>1 else s[-1], p99_ms: s[int(n*0.99)] if n>1 else s[-1]}`. The mean uses the unsorted sum. Floating-point sums in JS equal Python's when added in the same order, so keep insertion order.

**`get_token_stats()`**
- With no usage: exactly `{"total_prompt_tokens":0,"total_completion_tokens":0,"total_tokens":0}`.
- Otherwise totals cover all entries. `estimated_cost_usd = round(sum of truthy costs, 6)`. `by_model` skips entries without a model, logging the warning `"Token usage metric missing model name: %s. Model must be provided for proper tracking."`. Each model entry is `{prompt_tokens, completion_tokens, total_tokens, cost_usd (unrounded), call_count}`. Also `model_count`.
- `track_tokens`: `total = prompt + completion` when total is None.

**Other stats**
- `get_error_stats`: `{"total_errors":0}`, or `{total_errors, by_type, by_operation}`.
- `get_summary`: `{latency, tokens, errors, custom: {name: {count, sum, mean}}}`, only for non-empty value lists.

**`report_to_trace` exact call sequence**
1. `trace.update(metadata=…)`.
   - `metrics_summary` is always present.
   - When tokens are included and `by_model` exists: `model_usage{…, cost_usd: round(,6)}`, `total_cost_usd`, `total_tokens`, `model_count`.
   - When latency count > 0: `latency{count, mean_ms, p95_ms, p99_ms}`, each `round(,2)`.
   - When there are errors: `errors{total, by_type, by_operation}`.
2. `trace.update(tags=["metrics-reported", "has-llm-usage"?, "has-errors"?, "has-latency"?, then per model "provider:<model.split('/')[0] or 'openai'>", "model:<model>"])`.
3. Scores, in order:
   - `latency_mean_ms`, `latency_p95_ms`, `latency_p99_ms` (comments "Mean latency in ms", "P95 latency in ms", "P99 latency in ms").
   - If tokens > 0: `total_tokens` ("Total tokens used across all models"), `total_prompt_tokens` ("Total prompt tokens"), `total_completion_tokens` ("Total completion tokens"), `total_cost_usd` if truthy ("Total estimated cost in USD").
   - Per model, with `model_safe = model.replace("/","_").replace("-","_")`: `tokens_{m}` ("Tokens used for {model}"), `prompt_tokens_{m}`, `completion_tokens_{m}`, `cost_{m}_usd` if > 0 (`round(,6)`, "Cost for {model} in USD"), `calls_{m}` if > 0 ("Number of calls to {model}").
   - If include_errors: `error_count` (**always**, even 0, "Total errors encountered"), then `error_{type.lower()}` ("Count of {type} errors").
   - Custom metrics: `name` with value = sum ("Custom metric: {name}").
4. `trace.event(name="metrics_reported", input={"summary": get_summary()}, output={"status":"success"}, metadata={"timestamp": isoformat})`.

**`report_to_providers`**
- Warning `"Cannot report metrics: Provider manager not available"` if the manager is disabled.
- Scores: `latency_mean_ms` (if count > 0), `total_tokens` (if > 0), `error_count` (always).
- The whole thing is wrapped in a try with warning `"Failed to report metrics to providers: %s"`.

**Global collector**: `get_metrics_collector` is a lazy singleton. `initialize_metrics_collector` always replaces it (logs at info). `reset_metrics` clears the global collector.

**Prometheus text** (lines joined by `"\n"`, **no trailing newline**):
- When latency count > 0:
  - `# HELP orchestrator_latency_ms Request latency in milliseconds`
  - `# TYPE orchestrator_latency_ms gauge`
  - `orchestrator_latency_mean_ms {:.2f}`, `_p95_ms`, `_p99_ms`
  - `orchestrator_latency_count {int}`
- When tokens > 0:
  - HELP/TYPE `orchestrator_tokens_total` counter
  - `orchestrator_tokens_prompt_total N`, `orchestrator_tokens_completion_total N`, `orchestrator_tokens_total N`
  - if cost: HELP/TYPE `orchestrator_cost_usd` counter, then `orchestrator_cost_usd {:.6f}`
  - per model: `orchestrator_tokens_by_model{model="M"} N`, plus if cost `orchestrator_cost_by_model_usd{model="M"} {:.6f}`
- Always:
  - `# HELP orchestrator_errors_total Total errors encountered`
  - `# TYPE orchestrator_errors_total counter`
  - `orchestrator_errors_total N`
  - per type: `orchestrator_errors_by_type{type="T"} N`
- Custom: `metric_name = "orchestrator_custom_" + name.replace('-','_').replace('.','_')`, with HELP `Custom metric: {name}`, TYPE gauge, and value `{sum}` rendered as Python `str()`. `increment` defaults to `1.0`, so it renders as `3.0`. Use `pyFloatStr`.
- Push: POST `{gateway_url.rstrip('/')}/metrics/job/{job}` plus `/instance/{instance}`, header `Content-Type: text/plain`, basic auth only if both username and password. Success on 200/202. Failures log a warning and return False. Exceptions log an error and return False. aiohttp ImportError → warning `"aiohttp not installed, cannot export to Prometheus"`; there is no TS equivalent (fetch is always present).

**StatsD** (joined by `"\n"`, one UDP datagram):
- `{p}.latency.mean:{:.2f}|g`, `p95`, `p99`, `{p}.latency.count:{n}|c`
- `{p}.tokens.prompt:N|c`, `completion`, `total`
- `{p}.cost.usd_micro:{int(cost*1e6)}|c` (truncation, i.e. `Math.trunc`)
- `{p}.errors.total:N|c` always.
- Default prefix `orchestrator`, host `localhost`, port 8125.

**JSONFileExporter**
- Record is `{"timestamp": iso, "metrics": …}`.
- With append and an existing file: parse it. A list gets the record appended. Anything else becomes `[existing, record]`. A JSON parse error is replaced by `[record]`.
- With append and no file: `[record]`. Without append: the bare record.
- `indent=2` if pretty, `default=str`. Use `pyJsonDumps(indent=2)` so a file shared with Python stays byte-identical, except for the integral-float caveat.

**CompositeExporter**: success if any exporter returned exactly `true`. `export_metrics(exporter, collector=None, reset_after_export=False)` resets the collector only on success.

### 3.8 Background task registry

- Strong references are held until settle. Failures log at error: `"BackgroundTaskRegistry[%s]: task %s failed: %s"` (name, label, err). Cancelled tasks are silent.
- `drain(timeout)` is a no-op when empty. Otherwise it logs debug `"… draining %d task(s)"`. On timeout it logs warning `"BackgroundTaskRegistry[%s]: %d task(s) did not finish within %ss"` and **does not cancel**.
- `pending_count` and `len()` reflect in-flight tasks. The container's registry is named `"container"`.

### 3.9 Health check results (dict shape + messages)

**Shapes**
- `HealthCheckResult.to_dict()` = `{name, status: value, message, latency_ms: round(,2), details, checked_at: isoformat}`.
- `OverallHealthResult.to_dict()` = `{status, total_latency_ms: round(,2), checked_at, checks: {name: result_dict}}`. Duplicate names collapse in the dict, last wins.

**Overall status**
- All HEALTHY (including an empty list) → healthy.
- Else any UNHEALTHY → unhealthy.
- Else any DEGRADED → degraded.
- Else unknown.

**Default checks**, registered in this order: `redis`, then `milvus` if `settings.vector_store_provider == "milvus"` else `qdrant`, then `langfuse`, `llm`, `temporal`, `session_persistence`.

**Timeouts and wrapper failures**
- Timeout → UNHEALTHY `"Health check timed out after {timeout}s"`. The timeout renders as Python float str: `10.0` → `"10.0s"`; use `pyFloatStr`.
- Exception → UNHEALTHY `"Health check failed: {e}"`.
- A rejected gather entry → name `"unknown"`, `"Check failed: {e}"`.

**Messages and details (verbatim)**

redis:
- disabled → HEALTHY `"Redis disabled (SESSION_ENABLED=false)"`, `{enabled: False}`.
- ok → `"Redis connection successful"`, `{enabled, host, port, redis_version (or "unknown")}`.
- missing package → UNHEALTHY `"redis package not installed"`.
- failure → UNHEALTHY `"Redis connection failed: {e}"`, `{host, port, error}`.

qdrant:
- `"Qdrant disabled (MEMORY_ENABLED=false)"`.
- `"Qdrant connection successful"`, `{enabled, host, port, collection_count}`.
- `"qdrant-client package not installed"`.
- `"Qdrant connection failed: {e}"`.

milvus:
- `"Milvus disabled (MEMORY_ENABLED=false)"`.
- `"Milvus connection successful"`, `{enabled, uri, collection_count}`.
- `"pymilvus package not installed. Run: pip install pymilvus"`. TS: `"@zilliz/milvus2-sdk-node package not installed. Run: npm install @zilliz/milvus2-sdk-node"`.
- `"Milvus connection failed: {e}"`, `{uri (recomputed), error}`.

langfuse:
- disabled → `"Langfuse disabled (LANGFUSE_ENABLED=false)"`.
- missing keys → DEGRADED `"Langfuse credentials not configured"`, `{enabled: True, configured: False}`.
- auth ok → `"Langfuse authentication successful"`, `{enabled, configured, host}`.
- auth false → UNHEALTHY `"Langfuse authentication failed"`, `{enabled, host}`.
- missing package → `"langfuse package not installed"`.
- failure → `"Langfuse connection failed: {e}"`.

llm:
- no keys among openai, anthropic, gemini, azure → DEGRADED `"No LLM API keys configured"`, `{openai: False, anthropic: False, gemini: False, azure: False}`.
- ok → `"LLM configured with model: {model}"`, `{default_model, openai, anthropic, gemini, azure, max_tokens}`.
- exception → DEGRADED `"LLM check warning: {e}"`, adding `warning`.

temporal:
- disabled → `"Temporal disabled (TEMPORAL_ENABLED=false)"`.
- ok → `"Temporal connection successful"`, `{enabled, host, namespace}`.
- missing package → DEGRADED `"temporalio package not installed (pip install shyftlabs-continuum[temporal])"`, `{enabled: True, installed: False}`. TS hint: `npm install @temporalio/client`.
- failure → UNHEALTHY `"Temporal connection failed: {e}"`.

session_persistence:
- disabled → HEALTHY `"Sessions disabled (SESSION_ENABLED=false)"`, `{enabled: False, persistence_degraded: False}`.
- not initialized → HEALTHY `"Session client not initialized yet"`, `{enabled: True, persistence_degraded: False, initialized: False}`.
- degraded → DEGRADED `"Session persistence degraded to non-durable in-memory store"`.
- ok → HEALTHY `"Session persistence active (durable backend)"`.
- exception → UNKNOWN `"Could not determine session persistence state: {e}"`.

Python booleans in details become JS `true`/`false` in JSON (identical wire format).

### 3.10 Container and lifecycle ordering

**Container.shutdown()** (always async):
1. Langfuse: if initialized and the client is non-null and not shared, `flush()` then `shutdown()` (await both in TS). If shared, debug log "Langfuse is a shared service, skipping all operations (no flush, no shutdown)".
2. Tracing manager: if initialized and not shared, `shutdown()`.
3. Drain background tasks if any are pending, with a 10 s timeout.
4. Memory client close, 5 s timeout. On timeout, warn `"Memory client close timed out after 5s — force-releasing reference"` and set the reference to null.
5. `provider = self.session_provider`. This getter can lazily init the session client. If the session is initialized, the provider is non-null and the service is not shared: `provider.close()` with a 5 s timeout. A provider without `close` gets the debug log "Session provider doesn't have close() method".
6. LLM `cleanup()` with a 5 s timeout. On timeout, null the reference.
7. `reset()`, then info `"Container shutdown complete"`.

**Container accessors**
- `llm_client` throws `RuntimeError("LLM client not initialized. Call set_llm_client() first.")` (TS: `Error` with the same message) when it is null after init.
- `memory_client`, `session_client`, `session_provider`, `langfuse_client` and `tracing_manager` return null when the matching `enable_*` is false. Note that `tracing_manager` keys off `enable_langfuse`.
- `has_memory_client` also requires `memory_client.is_enabled`.
- `initialize_all()` returns `{llm, memory?, session?, langfuse?}` booleans.
- `reset_container()` resets and nulls the global, then calls `reset_global_memory()` and `reset_global_session()`. In Python each is skipped if its import fails; in TS they are always called.
- `ContainerConfig` defaults: `auto_initialize=True`, `enable_memory=settings.memory_enabled`, `enable_session=settings.session_enabled`, `enable_langfuse=settings.langfuse_enabled`, and the four `*_config` dicts default to None.

**Lifecycle.initialize()**
1. If RUNNING: `{success: true, warnings: ["SDK already initialized"]}`. If INITIALIZING: `{success: false, errors: ["Initialization already in progress"]}`. Otherwise set INITIALIZING.
2. `validate_configuration()`. Errors and warnings are stringified as `"[ERROR] FIELD: message"` / `"[WARNING] …"`. If there are errors and `fail_on_unhealthy`: FAILED and return. If there are no errors, log `"✓ Configuration validated"`.
3. If `verify_connections`: `check_all(timeout=10.0)`. An UNHEALTHY check goes to errors when fail_on_unhealthy, else to warnings, as `"{name}: {message}"`. DEGRADED goes to warnings. Others log `✓`. If there are errors and fail_on_unhealthy: FAILED and return.
4. `_initialize_clients()`:
   - observability if `ObservabilityConfig().is_configured()`; component `"observability"` if the manager is enabled.
   - memory: `initialize_global_memory()` → `"memory"`.
   - session: `initialize_global_session_client()` → `"session"`.
   - temporal: `get_temporal_client().connect()` → `"temporal"`.
   - Every step catches its own errors and logs a warning.
5. `_log_service_configurations()`. Lines are verbatim.
6. Signal handlers, if enabled.
7. RUNNING, `success: true`.
- Any exception → FAILED with `"Initialization error: {e}"`.

**validate_configuration** (fields and messages verbatim, never include values):
- memory_enabled:
  - `QDRANT_HOST` "Required when MEMORY_ENABLED=true" (error). Note that this is checked even when the provider is milvus; preserve.
  - `MEMORY_LLM_MODEL` "Not set, will use default model for memory extraction" (warning).
  - `EMBEDDER_MODEL` "Not set, will use default embedder" (warning).
- session_enabled: `SESSION_REDIS_HOST` "Required when SESSION_ENABLED=true".
- langfuse_enabled: `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` "Required when LANGFUSE_ENABLED=true".
- no LLM key: `LLM_API_KEY` "No LLM API key configured (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.)" (warning).
- no default model: `DEFAULT_LLM_MODEL` "Not set, will need to specify model in each request" (warning).

**shutdown()**
- Ignored unless RUNNING (SHUTTING_DOWN and SHUTDOWN are ignored with a debug log). Set SHUTTING_DOWN.
- Run callbacks concurrently with `shutdown_timeout` (default 10.0). On timeout, warn `"Shutdown callbacks timed out after %ss"`.
- `_shutdown_clients`:
  - observability (if a component and not shared): `manager.flush()` then `manager.shutdown()`.
  - temporal: stop the worker if it is running, then disconnect if connected.
  - `container.shutdown()`.
  - if `"memory"` is a component: close the global memory client if enabled, then `reset_global_memory()`.
- SHUTDOWN, even on exception.

**Async CM**: `__aenter__` raises `RuntimeError(f"SDK initialization failed: {errors}")` only when it failed **and** fail_on_unhealthy. `errors` renders as a Python list repr, e.g. `['a', 'b']`. TS: render with `pyListRepr`, or document the format change; it is not a wire format.

**Globals**
- `get_lifecycle_manager(...)` honours its arguments only on the first call.
- `initialize_orchestrator(fail_on_unhealthy, verify_connections)` passes only those two arguments.
- `shutdown_orchestrator()` is a no-op if no global exists.

### 3.11 Env vars / config keys read by this group (via `settings`)

| Key | Default |
|---|---|
| `LANGFUSE_ENABLED` | True |
| `LANGFUSE_PUBLIC_KEY` | – |
| `LANGFUSE_SECRET_KEY` | – |
| `LANGFUSE_HOST` | `http://localhost:3000` |
| `LANGFUSE_SAMPLE_RATE` | 1.0 |
| `LANGFUSE_FLUSH_INTERVAL` | 1 (seconds) |
| `LANGFUSE_FLUSH_AT` | 15 |
| `LANGFUSE_DEBUG` | False |
| `LANGFUSE_RELEASE` | – |
| `ENVIRONMENT` | `development` |
| `SHARED_SERVICES_ENABLED` | **True** |
| `MEMORY_ENABLED` | True |
| `SESSION_ENABLED` | True |
| `SESSION_REDIS_HOST` | localhost |
| `SESSION_REDIS_PORT` | **6380** |
| `SESSION_REDIS_PASSWORD` | – |
| `SESSION_REDIS_DB` | 0 |
| `SESSION_REDIS_SSL` | False |
| `VECTOR_STORE_PROVIDER` | **milvus** |
| `QDRANT_HOST` | localhost |
| `QDRANT_PORT` | 6333 |
| `QDRANT_API_KEY` | – |
| `MILVUS_URI` | – (resolved via `resolve_milvus_uri`) |
| `MILVUS_HOST` | localhost |
| `MILVUS_PORT` | 19530 |
| `MILVUS_TOKEN` | – |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `AZURE_API_KEY` | – |
| `DEFAULT_LLM_MODEL` | `gpt-4o-mini` (provider-aware validator in config) |
| `MEMORY_LLM_MODEL` | – |
| `EMBEDDER_MODEL` | – |
| `TEMPORAL_ENABLED` | False |
| `TEMPORAL_HOST` | `localhost:7233` |
| `TEMPORAL_NAMESPACE` | `default` |
| `SYSTEM_ONE_BACKEND` | – |

The config group owns parsing. This group must read through the `settings` object, never `process.env` directly, so test monkeypatching (`settings.x = …`) keeps working.

### 3.12 Cross-language trace sharing

This group has no Redis keys or storage. The shared surface is the **Langfuse ingestion payload**: the JS SDK posts the same ingestion API events as Python v2. For a Python and a JS service to emit indistinguishable traces, keep these identical:
- Observation names: `agent.{name}`, `error.{ctx}.{Type}`, `error-{code}`, `error`, `metrics_reported`, span names from callers.
- Metadata keys: `latency_ms`, `environment`, `error_type`, `policy_denied`, `denial`, `tool_type`, `agent_type`, `_truncated`, `_original_size`, `preview`, `_redacted`.
- Levels: `DEFAULT`, `DEBUG`, `WARNING`, `ERROR`.
- Tags: `error`, `metrics-reported`, `has-llm-usage`, `has-errors`, `has-latency`, `provider:*`, `model:*`.
- Score names (§3.7) and usage keys (`prompt_tokens`/`completion_tokens`/`total_tokens`).

Exception class names in `error_type` must match Python. The exceptions group must keep the Python class names (`LLMError`, …). For JS built-ins, `TypeError`/`RangeError`/`Error` are allowed to differ from Python's `ValueError`/`KeyError`.

---

## 4. Things that cannot be ported 1:1, and the decided approach

### 4.1 ContextVar → `createContextVar` over AsyncLocalStorage (decided)

New file `packages/core/src/async-context.ts`. It must land first, because the logging, security and observability groups all need it.
- There is one `AsyncLocalStorage<ReadonlyMap<symbol, unknown>>` per process (so `run()` scopes stay cheap).
- `createContextVar<T>(name: string, defaultValue: T)` returns:
  - `get(): T` reads the current map, falling back to the default;
  - `set(v): Token<T>` copies the map, sets the value, calls `als.enterWith(newMap)` and returns `{var, prev, prevPresent, used:false}`;
  - `reset(token)` throws `Error("Token has already been used once")` on reuse, otherwise copies the map, restores prev or deletes, and calls `enterWith`;
  - `run(v, fn)` gives a scoped override via `als.run(newMap, fn)`.
- `enterWith` semantics match Python's "same Task" visibility. A set inside an awaited callee is visible to the caller afterwards, and Python behaves the same within one Task. Promises created earlier keep their snapshot, which matches create_task/gather copying the context. Python's `Token.reset` from a *different* Context raises ValueError. That is not detectable in JS and is accepted.
- **Browser fallback**: if `node:async_hooks` is unavailable (no `AsyncLocalStorage` global or import fails), use a single module-global map. This is **not async-safe**, and a one-time warning is logged. Deno, Bun and Cloudflare (`nodejs_compat`) all provide ALS.
- `TraceScope`, `SpanScope` and `ContextScope` expose both `enter()/exit()` (an imperative pair matching `__enter__/__exit__`) and `run(fn)`/`runAsync(fn)`. Also expose `[Symbol.dispose]`/`[Symbol.asyncDispose]` for TS 5.2 `using`/`await using`, which is the closest analogue of `with`.

### 4.2 Langfuse Python v2 → `langfuse` npm v3 (legacy low-level client)

Use the `langfuse` package. It is fetch-based and runs on Node, Bun, Deno and edge, and its `trace()/span()/generation()/event()/score()` API mirrors Python v2. **Do not** use `@langfuse/tracing` (the v4 OTel API).

Constructor mapping: `new Langfuse({publicKey, secretKey, baseUrl: host, flushAt: flush_at, flushInterval: flush_interval * 1000 /* seconds→ms */, release, enabled: true})`. Call `.debug()` if `debug`. Pass every value explicitly, because the JS SDK also reads `LANGFUSE_*` env itself. Do **not** pass `sampleRate`: sampling stays in `LangfuseClient.should_sample()`, the single sampling point.

Argument renames at the boundary only (in `langfuse-client.ts`, `tracing.ts` and the SpanScope client calls):
- `user_id→userId`, `session_id→sessionId`, `trace_id→traceId`
- `parent_observation_id→parentObservationId`, `observation_id→observationId`
- `model_parameters→modelParameters`, `status_message→statusMessage`, `data_type→dataType`
- `expected_output→expectedOutput`, `dataset_name→datasetName`
- `is_active→isActive` (deprecated in JS; also map to `labels: [...labels, "production"]` when `is_active` is true and `"production"` is not already in labels. The Python v2 SDK does exactly this internally.)
- `cache_ttl_seconds→cacheTtlSeconds`
- `get_trace_url→getTraceUrl`

Usage dict: pass `{promptTokens, completionTokens, totalTokens}`. The JS SDK also accepts `{input, output, total}`. Pick the camel `prompt*` form, which serialises to the same ingestion `usage` as Python.

Sync vs async:
- `trace/span/generation/event/score/update/end` are sync in both SDKs, so they stay sync.
- `flush()` → `await langfuse.flushAsync()`. `shutdown()` → `await langfuse.shutdownAsync()`.
- `getPrompt(name, version, {label, cacheTtlSeconds})`, `createPrompt`, `createDataset`, `getDataset` and `createDatasetItem` are Promise-returning, so the provider, manager and client methods for them are `async`.
- Callers in Python that call `.flush()` synchronously (decorators' `finally`, tracing, error reporter) call `void manager.flush().catch(()=>{})` (fire-and-forget) where the Python call site is sync. Where the call site is already async, they `await` it.

`auth_check()` does not exist in JS v3. Implement `langfuseAuthCheck(host, pk, sk, signal)` as `fetch(new URL("/api/public/projects", host), {headers:{Authorization: "Basic "+btoa(pk+":"+sk)}})` returning `res.ok`. Python v2's `auth_check` hits the same endpoint. `LangfuseClient.auth_check` and `health._check_langfuse` both use it.

Optional dependency: `langfuse` is listed in `optionalDependencies`/peer-optional. `initializeObservability()` becomes **async-capable**. Export `initializeObservability(config?): ProviderManager`, which works if the module was preloaded, and `initializeObservabilityAsync(config?)`, which does `await import("langfuse")` first and then calls the sync one. If the import fails, `LangfuseClient.initialize()` follows the "package not installed" branch (`_initialized=true`, log error). The container and lifecycle (both async-capable) call the async variant. This is a documented API addition.

### 4.3 Sync `flush()`/`shutdown()` become async

- In Python, `ProviderRegistry.flush_all/shutdown_all`, `ProviderManager.flush/shutdown`, `TracingManager.flush/shutdown` and `ErrorReporter.flush` are sync. In TS they return `Promise<void>`. The provider registry runs them sequentially in insertion order and catches errors per provider. Log texts are unchanged.
- The `_cleanup` exit hook awaits `flushErrors()` raced against 5000 ms. It is registered with `process.once("beforeExit")` (guarded). `beforeExit` does not fire on `process.exit()` or fatal signals, unlike atexit, which runs on normal interpreter exit. This is accepted and documented.

### 4.4 Decorators without `inspect`

- **Function kind detection.** `fn.constructor.name` distinguishes `AsyncGeneratorFunction`, `GeneratorFunction` and `AsyncFunction`. The tsconfig target must be ≥ ES2018 so these are not downleveled. A plain function that returns a Promise is detected at call time: if the result is thenable, switch to the async path (run the span across `await`). This also covers transpiled async functions.
- **Input capture.** Option `argNames?: string[]` (with optional `defaults?: Record<string, unknown>` to emulate `apply_defaults`) builds `{name: value}`. Option `inputMapper?: (...args) => unknown` takes full control. Without either, the default is `{"args": args}`. Do **not** parse `fn.toString()`, because minifiers break it. Tests in `test_span_input_capture.py` are ported using `argNames`.
- **Receiver.** For class-method decorators (`ClassMethodDecoratorContext`) the receiver is `this` and never in args. `_getFunctionInput(fn, args, kwargs, {argNames, isMethod})` keeps the Python rule for parity tests (a param 0 named `self`/`cls` is dropped only when isMethod).
- **kwargs.** JS has no kwargs. `trace_agent`'s `kwargs.get("user_id")` maps to: the first argument, if it is a plain object with `user_id` or `userId`; otherwise `inputData?.user_id`. The same applies to `session_id`.
- **Decorator-time patching.** Python tests patch `continuum.observability.decorators.observe` to an identity function before importing modules. In TS, use `vi.mock("@shyftlabs/continuum-observability", …)` with an identity `observe`. As an alternative, export `setObserveEnabled(false)` (a module flag that makes new wrappers no-op pass-throughs). Add the flag; it costs one line.

### 4.5 Exceptions, tracebacks, KeyboardInterrupt

- `traceback.format_exc()` returns the *currently handled* exception's traceback, or `"NoneType: None\n"` outside an except block. TS uses `error.stack ?? \`${error.name}: ${error.message}\``. The value is the error's own stack, not "current". This is a documented divergence (better behaviour, same key).
- `report_exception(context, …)` relies on `sys.exc_info()`. TS signature: `reportException(context: string, error: unknown, opts?)`. The compat alias keeps the Python argument order, with the error as a required option `{error}`.
- `except (KeyboardInterrupt, SystemExit): raise` has no JS analogue (signals are events, not exceptions). Keep a comment `// parity: KeyboardInterrupt/SystemExit propagate in Python; signals are events in JS` so the ported source-inspection test (test_issue03) can assert the comment exists. Alternatively drop that test and record it in the test map.
- Python `TimeoutError` from `asyncio.wait_for` maps to the `withTimeout` helper throwing a `TimeoutError` class. Unlike Python, the underlying promise **keeps running**. Health checks receive an `AbortSignal` and must pass it to fetch, ioredis (`disconnect()` on abort) and the Temporal connect (`signal`).

### 4.6 Background tasks: no "no running loop", no cancel, unhandled rejections

- In JS there is always an event loop, so `spawn` never returns null. `test_spawn_without_running_loop_returns_none` is dropped (N/A) and recorded.
- JS promises cannot be cancelled. The registry never cancelled tasks anyway (drain does not cancel), so only test cleanup is affected. Use short fake-timer sleeps.
- Node crashes the process on an unhandled rejection. The registry **must** attach a rejection handler that logs, which is the equivalent of `_on_done`. Spawning a factory that throws synchronously is converted to a rejected promise and logged.
- Edge runtimes kill pending promises after the response. The constructor option `waitUntil` forwards each spawned promise to `ctx.waitUntil`.

### 4.7 Signals / atexit in lifecycle

- `loop.add_signal_handler` becomes `process.on("SIGTERM"|"SIGINT", () => void this._signalHandler(sig))`, only when `typeof process?.on === "function"` and the runtime is not Deno. On Deno use `Deno.addSignalListener`. Registering a listener disables Node's default exit, matching Python, where add_signal_handler suppresses KeyboardInterrupt. **Do not call `process.exit()`**; that is parity.
- The `atexit` fallback becomes `process.once("beforeExit", () => this._syncShutdown())`, where `_syncShutdown` returns a Promise. The `new_event_loop().run_until_complete` branch is not needed.
- Edge, browser and Workers have no signals: skip with a debug log ("Signal handlers not supported in this runtime").

### 4.8 Threads and locks

All `threading.Lock` and double-checked singletons become plain lazy module variables, since JS is single-threaded. Re-entrancy across `await` is the only hazard:
- **Lifecycle** sets `INITIALIZING`/`SHUTTING_DOWN` synchronously before the first `await`. Keep that order.
- **Container** getters are sync, so there is no interleaving.
- **Health `to_thread`** calls become native async clients.

### 4.9 Python-number and string formatting parity

Use the `py-compat.ts` helpers (§2 footer) everywhere a number or date is rendered into a wire string: Prometheus, StatsD, JSON exporter, health `to_dict`, error timestamps, and the truncation size measurement.

Accepted tolerance: JS cannot tell `1.0` from `1`, so integral floats render without `.0` except where the Python source *always* produces a float. Custom metric sums and the health timeout message use `pyFloatStr` for that reason. This is documented, not a bug.

### 4.10 Pydantic models → zod

- `TraceData`, `SpanData` and `GenerationData` become zod schemas plus classes. `SpanLevel` is validated (`z.enum(["DEBUG","DEFAULT","WARNING","ERROR"])`).
- `ObservabilityConfig` uses zod with `sample_rate: z.number().min(0).max(1)`. Invalid input throws `ZodError`, which `LangfuseProvider` catches (the Python fallback path).
- `model_dump(exclude_none=True)` becomes a helper that drops `null`/`undefined`.

### 4.11 Health clients

- Python's Temporal hack (nulling `_bridge_client`) becomes a proper `connection.close()`.
- Qdrant and Milvus JS clients are async, so no worker thread is needed.
- ImportError branches become `await import(pkg)` failures, with the hint text updated to npm (§3.9). Message *prefixes* stay verbatim.

### 4.12 Dropped or N/A

- `ErrorReporter._auto_flush_interval`, `_initialized`, `_flush_timer` and `_reporter_initialized` are dead state in Python. They are kept as fields for parity but no timer is implemented (there is no periodic flush in Python either).
- `OrchestratorLifecycle._shutdown_event` is never used, so it is dropped.
- `aiohttp.TCPConnector(enable_cleanup_closed=False)` is N/A.
- `StatsD_Exporter` and `JSONFileExporter` return `false` and log an error on runtimes without `node:dgram`/`node:fs` (edge/browser).

---

## 5. Tests

Runner mapping:
- pytest-asyncio (`asyncio_mode = "auto"`) → vitest async tests.
- `unittest.mock.patch`/`MagicMock`/`AsyncMock` → `vi.fn()`, `vi.spyOn`, `vi.mock`.
- `monkeypatch.setattr(settings, …)` → mutate the exported `settings` singleton in `beforeEach`/`afterEach`, or use `vi.spyOn(settings, "x", "get")`.
- `monkeypatch.setitem(sys.modules, "langfuse", fake)` → `vi.mock("langfuse", () => ({ Langfuse: FakeLangfuse }))` or `vi.doMock` before dynamic import.
- Real-time sleeps → `vi.useFakeTimers()` with `vi.advanceTimersByTimeAsync`.
- fakeredis is not used by this group's direct tests. For ported health tests needing redis, use `ioredis-mock`; for integration, use testcontainers.
- respx/msw: the Prometheus and Langfuse auth fetch use `undici` `MockAgent` or `vi.spyOn(globalThis, "fetch")`.

### 5.1 Direct tests (owned by this group; must pass in WPs)

| Python test file | lines | tests | covers | fixtures / fakes | vitest port |
|---|---|---|---|---|---|
| `tests/unit/observability/test_error_reporter_exit.py` | 39 | 3 | `_cleanup` bounded to `_CLEANUP_FLUSH_TIMEOUT_SECONDS` (blocking flush, fast flush, flush raising) | `patch.object(er,"flush_errors", side_effect=...)`, real `time.sleep(60)` in a thread | `packages/observability/test/error-reporter-exit.test.ts`: make `_cleanup` read `flushErrors` through a mutable module object (`internals.flushErrors`) so `vi.spyOn` works. Use fake timers: a never-resolving promise, advance 5000 ms, assert resolved. |
| `tests/unit/observability/test_metrics_full.py` | 444 | 41 | LatencyMetric.stop, TokenUsageMetric cost, all collector stats, report_to_trace variants, report_to_providers (patched `provider_manager.get_provider_manager`), track_latency_async, global accessors (reset module global `mod._global_metrics_collector`), Prometheus formatting, JSON exporter (tempfile, append), StatsD (patched socket), Composite (AsyncMock exporters, close), export_metrics (+reset) | MagicMock trace, `tempfile`, `patch("socket.socket")`, `AsyncMock` | `metrics.test.ts` + `metrics-exporters.test.ts`. Use `os.tmpdir()` + `fs.mkdtemp`. StatsD: `vi.mock("node:dgram")`. Export `__resetGlobalMetricsCollectorForTests()` (or `_setGlobal`) because tests poke the module global. |
| `tests/unit/observability/test_observe_policy_denied.py` | 72 | 5 | `@observe` async/sync policy-denied not reported, normal error reported; `report_error` chokepoint drops PolicyDenied | `patch("...error_reporter.report_error")`, `patch("...get_error_reporter")`; agent exceptions `ModelAccessDeniedError`, `ToolAccessDeniedError`, `MemoryAccessDeniedError` | `observe-policy-denied.test.ts`. `decorators.ts` must call `reportError` via the module namespace object (`errorReporter.reportError`) so `vi.spyOn(errorReporterModule, "reportError")` intercepts it. Same for `getErrorReporter`. Needs the agent-exceptions group port, or local stub subclasses of `PolicyDeniedError`. |
| `tests/unit/observability/test_span_input_capture.py` | 141 | 11 | `_get_function_input` drops self/cls only for methods; decorated method has no self; `truncate_data` returns the measured round-trip, live objects → `"<X object at …>"` string, oversized → `_truncated`, unencodable → str, nested live, None | in-test classes, monkey-replaces `decorators._get_function_input` | `span-input-capture.test.ts`. Use `argNames` and `isMethod` options. The tuple-key case becomes a circular ref. The spy goes through the module-internals object. |
| `tests/unit/observability/test_telemetry_redaction.py` | 202 | 11 | `redact_for_telemetry` (no policy masks secrets, deny → placeholder with name, allow → mask, ambient policy via `use_active_policy`, subject-only, mask_secrets False passthrough & still deny); RunLifecycle.start_trace redacts input (agent group, FakeTracingManager via `monkeypatch.setattr(obs,"TracingManager",…)`); SpanScope input redaction (monkeypatched `tc.get_parent_client`); set_output deny; token-usage passthrough | MagicMock PolicyStore / `PolicyDecision`, security policy_context | `telemetry-redaction.test.ts`. 10 tests in this group. The `start_trace` test moves to the agent group's suite (cross-group); keep it listed there. |
| `tests/unit/test_background_task_registry.py` | 104 | 8 | spawn completes; ref held then released; multiple; exception isolated; **spawn without loop → None**; drain waits; drain noop; drain timeout on stuck task | asyncio sleeps, `task.cancel()` cleanup | `packages/core/test/background-tasks.test.ts`: 7 tests ported, the "no running loop" test dropped as N/A (§4.6). Fake timers for the stuck task. |
| `tests/unit/test_session_health_metric.py` | 124 | 7 | 5 tests on `HealthCheck._check_session_persistence` (degraded, healthy, disabled, registered by default, does not create session client); 2 tests on the session redis provider gauge (session group) | `monkeypatch.setattr(health_mod.settings, …)`, `get_container`/`reset_container`, `SessionClient` with `AsyncMock` provider | `packages/runtime/test/health-session-persistence.test.ts` (5). The 2 gauge tests stay with the session group. |

### 5.2 Cross-group tests touching this group (owned elsewhere; this group's API must satisfy them)

| test file | lines/tests | what it needs from this group |
|---|---|---|
| `tests/conftest.py` | 174 / fixture | `container` fixture: `reset_container(); get_container(); yield; reset_container()`. Port as the vitest fixture `useFreshContainer()` in shared test utils. |
| `tests/unit/system_one/conftest.py` | 103 / 0 | `reset_container()` autouse |
| `tests/unit/test_connector_langfuse.py` | 113 / 10 | `ObservabilityConfig(enabled, public_key, secret_key, host)` construction (connectors group). Fake `langfuse` module with `auth_check` becomes a fake fetch for `/api/public/projects`. |
| `tests/unit/test_connectors_wiring.py` | 80 / 5 | `get_container().connectors` registers defaults |
| `tests/unit/test_issue03_tools_infra.py` | 147 / 13 | 1 test: lifecycle source contains "KeyboardInterrupt"/"SystemExit" (§4.5) |
| `tests/unit/test_log_identity.py` | 461 / 33 | `ErrorReporter()._build_error_data(ValueError)` + `_report_via_provider_manager(mock_manager, data)` under `LogContext(user_id, session_id)`: `trace` kwargs `user_id`/`session_id` start with `id#`, equal the log rendering, and the plaintext is absent. JS kwargs become an options object, so the test inspects `manager.trace.mock.calls[0][0].user_id`. |
| `tests/unit/test_log_canary.py` | 955 / 43 | `LangfuseClient(config, auto_initialize=True)` never logs key material; `validate_configuration()` messages name fields not values; `monkeypatch.setattr("continuum.core.container.get_container", …)` |
| `tests/unit/test_log_content_redaction.py` | 562 / 34 | patches `continuum.observability.decorators.observe` to identity (→ `vi.mock` / `setObserveEnabled(false)`) |
| `tests/unit/test_handoff_lifecycle_integration.py` | 201 / 1 | same identity-observe patch |
| `tests/unit/agent/test_workflow_trace_grouping.py` | 232 / 10 | `set_trace_context`, `clear_trace_context`, `get_current_trace_id` imperative semantics across awaits (§3.1); `patch("continuum.observability.TracingManager", return_value=manager)`. The agent code must resolve `TracingManager` through the observability module namespace at call time so `vi.spyOn(obs, "TracingManager")` works. Alternatively expose `setTracingManagerFactory()`. **Decision:** export `tracingManagerFactory` (`{ create: () => new TracingManager() }`), which agent code calls and tests override. |
| `tests/unit/agent/test_dag_agent.py` (399/18), `test_loop_system_one.py` (216/14), `test_workflow_error_propagation.py` (222/4), `test_workflow_memory_agent.py` (477/24), `tests/unit/test_workflow_transparency.py` (409/12) | – | patch `continuum.observability.trace_context.*` (SpanScope / getters). Needs a patchable namespace or `vi.mock`. |
| `tests/unit/agent/test_handoff_content_trust.py` (529/29), `test_scanner_fail_closed.py` (265/14), `tests/unit/test_handoff_context.py` (313/11), `test_message_builder_refactor.py` (625/45), `tools/test_tool_context_prompt_opt_out.py` (185/12) | – | identity-patch `observe` |
| `tests/unit/agent/test_approval_system_one.py` (573/32), `test_router_system_one.py` (416/29), `test_runner_workflow_dispatch.py` (240/8), `test_workflow_system_one_gate.py` (451/30) | – | `continuum.core.container` / `get_container` patched; `set_system_one_classifier` |
| `tests/unit/test_max_turns_partial_response.py` (324/10), `test_run_finalizer_refactor.py` (182/5), `tools/test_tool_change_reporting.py` (413/19) | – | patch `observability.metrics.get_metrics_collector` |
| `tests/unit/tools/test_mcp_util.py` | 855/51 | patch `observability.provider_manager.get_provider_manager` |
| `tests/unit/test_session_ownership.py` | 596/46 | `from continuum.core.context import _user_id; _user_id.set("victim")` must NOT grant a principal. Export `_userIdVar` from `@shyftlabs/continuum-core/context`. |
| `tests/unit/test_session_client_background_memory.py` | 482/25 | `BackgroundTaskRegistry` (spawn, drain, pending_count), `patch("continuum.core.container.get_container")` |
| `tests/integration/test_memory_background_write.py` | 447/13 | `Container`, `ContainerConfig`, `get_container`, `reset_container`; container `shutdown()` drains background tasks before closing memory |

**Patchability rule (applies to every module in this group):** cross-module calls that Python tests patch by dotted path must, in TS, go through an exported mutable object, or be mockable with `vi.mock` at the module level. The targets are `report_error`, `get_error_reporter`, `get_provider_manager`, `get_metrics_collector`, `get_container`, `TracingManager`, `flush_errors`, `_get_function_input`, `get_parent_client` and `observe`. Decision: each module exports a frozen public API and calls its own cross-module dependencies via `import * as ns from "./x"` namespace access, which `vi.spyOn(ns, "fn")` can intercept under vitest's ESM mocking. In addition, `getContainer` and `getProviderManager` accept an override via `__setForTests(...)`.

### 5.3 Test totals for this group

- Direct Python tests: 3 + 41 + 5 + 11 + 11 + 8 + 7 = **86** across 7 files.
- Ported in this group: 3 + 41 + 5 + 11 + 10 + 7 + 5 = **82**. Moved to the agent group: 1. Moved to the session group: 2. Dropped as N/A: 1.
- **New TS-only tests to add**, one small file each, because the Python suite has no direct coverage here:
  - `trace-context.test.ts`: token restore of all 8 vars; None does not clear; enterWith visibility across await; child-promise isolation; SpanScope no-trace skip; manager path without id; PolicyDenied not ERROR.
  - `tracing.test.ts`: create_trace guard returns null or existing; the trace() CM leak; span dummy; error event shape.
  - `provider-manager.test.ts`: first-non-null; flush enabled-only vs shutdown all; get_prompt stops at the first result.
  - `langfuse-client.test.ts`: sampling only on trace; tag/metadata merge; init failure retry semantics; seconds→ms.
  - `initialization.test.ts`.
  - `py-compat.test.ts`: pyJsonDumps length equals Python for a fixture set generated once from Python and checked in as JSON. `pyIsoformat`, `pyRound` ties.
  - `container.test.ts`: shutdown order with spies, shared vs not shared, timeouts null references.
  - `health.test.ts`: overall-status table, timeout message, each check with mocked clients.
  - `lifecycle.test.ts`: state machine, validate_configuration matrix, callbacks timeout.

---

## 6. Work packages

Effort is in agent-hours (porting + tests + review), assuming the foundation groups (config, logging, exceptions, utils/secrets) exist.

### 06-observability-core-WP1: async-context primitive, core context, background tasks, py-compat helpers
- **Files:** NEW `packages/core/src/async-context.ts`, NEW `packages/core/src/py-compat.ts`, NEW container locator `packages/core/src/container-locator.ts` (`IContainer` interface + `setContainerLocator`/`locateContainer`), `core/context.py` (389) → `packages/core/src/context.ts`, `core/background_tasks.py` (137) → `packages/core/src/background-tasks.ts`. About 526 Python lines plus about 300 new TS.
- **Depends on:** logging group (`getLogger`). Nothing else. **Must land before** logging's ContextVar port if logging has not landed yet. Coordinate: if logging is ported first, it must adopt this async-context.
- **Acceptance:**
  - 7 ported tests from `test_background_task_registry.py` pass. The no-loop test is recorded as N/A.
  - New `async-context.test.ts` passes: set/reset/run, reuse throws, await visibility, child isolation.
  - New `py-compat.test.ts` passes, using Python-generated fixtures: `json.dumps(default=str)` lengths for 30 sample payloads incl. non-ASCII and nested; `isoformat`; `round` ties; `str(float)`.
  - New `context.test.ts` covers set/restore/clear and the scopes.
  - `_userIdVar` is exported.
- **Effort:** 4–6 h.

### 06-observability-core-WP2: config, redaction, provider base/registry, Langfuse client and provider
- **Files:** `observability/config.py` (163), `observability/data_redaction.py` (62), `observability/providers/base.py` (365), `observability/providers/registry.py` (181), `observability/providers/langfuse_client.py` (413), `observability/providers/langfuse.py` (320), `observability/providers/__init__.py` (27). 1,531 lines.
- **Depends on:** WP1; config group (`settings`); utils/secrets (`redactDict`); security group (`resolveActivePolicy`, `PolicyStore.check` decision `{allowed, policy_name}`); npm `langfuse@^3`, `zod`.
- **Acceptance:**
  - 10 of 11 `test_telemetry_redaction.py` tests pass. The SpanScope ones come in WP4. For WP2 the 7 pure `redact_for_telemetry` tests must pass.
  - New `langfuse-client.test.ts` (with `vi.mock("langfuse")`) passes: sampling, merge rules, init branches (not configured / missing package / ctor throws then retry), flushInterval ms, never logging keys.
  - The `test_log_canary` Langfuse-keys case passes when the logging group runs it.
  - The `test_connector_langfuse.py` config cases pass for the connectors group.
- **Effort:** 6–8 h.

### 06-observability-core-WP3: provider manager, initialization, error reporter
- **Files:** `observability/provider_manager.py` (468), `observability/initialization.py` (175), `observability/error_reporter.py` (552). 1,195 lines.
- **Depends on:** WP2; exceptions group (`OrchestratorError`, `ErrorSeverity`, `PolicyDeniedError`, `setErrorReporter`); logging group (`getLogContext`, `logId`).
- **Acceptance:**
  - `test_error_reporter_exit.py` (3) passes.
  - The `test_observe_policy_denied.py` chokepoint tests (2) pass.
  - The `test_log_identity.py` ErrorReporter pseudonymisation tests pass, run by the logging group's suite against this code.
  - New `provider-manager.test.ts` and `initialization.test.ts` pass: the langfuse-config bug is preserved, the exceptions hook is wired, `reset_initialization` clears the registry.
  - New `error-reporter.test.ts` passes: event-vs-trace branch, names, metadata keys, deque cap 1000, immediate default rules, disable/enable.
- **Effort:** 5–7 h.

### 06-observability-core-WP4: trace context and tracing object model
- **Files:** `observability/trace_context.py` (686), `observability/tracing.py` (1005). 1,691 lines.
- **Depends on:** WP1 (async-context, py-compat), WP2 (redaction, Langfuse client types), WP3 (provider manager).
- **Acceptance:**
  - The 7 `truncate_data` tests from `test_span_input_capture.py` pass.
  - The 3 SpanScope tests from `test_telemetry_redaction.py` pass.
  - New `trace-context.test.ts` and `tracing.test.ts` pass (§5.3), including the imperative-set-across-await scenario that mirrors `test_workflow_trace_grouping`.
  - `tracingManagerFactory` is exported.
  - All quirks marked `// parity:` (id mismatch, context leak, create_trace null) are covered by assertions.
- **Effort:** 8–10 h.

### 06-observability-core-WP5: decorators and the observability barrel
- **Files:** `observability/decorators.py` (711), `observability/__init__.py` (151), plus `compat.ts` snake-case aliases. 862 lines.
- **Depends on:** WP3, WP4; exceptions group (`PolicyDeniedError`); the agent exceptions stubs for the tests.
- **Acceptance:**
  - `test_observe_policy_denied.py` (all 5) passes.
  - The 4 decorator tests of `test_span_input_capture.py` pass (all 11 now).
  - New `decorators.test.ts` passes: sync, async, Promise-returning-sync, sync generator and async generator spans; trace_agent sync/async matrix (§3.6) incl. the trace_client bug and the no-context warning; trace_tool metadata; ObservationContext enter/exit; method-decorator form; `setObserveEnabled(false)`.
  - The barrel exports exactly the 52 `__all__` names plus the subpath extras (assert with a snapshot test of `Object.keys`).
- **Effort:** 6–8 h.

### 06-observability-core-WP6: metrics collector and exporters
- **Files:** `observability/metrics.py` (1190) → `metrics.ts` + `metrics-exporters.ts`.
- **Depends on:** WP1 (py-compat), WP3 (provider manager), WP4 (`Trace` type).
- **Acceptance:**
  - All 41 `test_metrics_full.py` tests ported and passing.
  - Prometheus output is byte-compared against a Python-generated golden string for a fixed collector state (checked-in fixture).
  - The StatsD datagram matches its golden.
  - The JSON file round-trips with a Python-written file.
  - Edge guard: the exporters return false without `node:` modules (mocked import failure).
- **Effort:** 5–7 h.

### 06-observability-core-WP7: health checks and DI container
- **Files:** `core/health.py` (731), `core/container.py` (727). 1,458 lines.
- **Depends on:** WP1 (locator, background tasks), WP2–WP4 (`ObservabilityConfig`, `initializeObservabilityAsync`, `getProvider`, `TracingManager`); llm group (`LLMClient`, `getContextWindowManager().getModelLimits`); memory group (`MemoryClient`, `MemoryConfig`, `resetGlobalMemory`); session group (`SessionClient`, `SessionConfig`, `BaseSessionProvider`, `persistence_degraded`, `resetGlobalSession`); connectors group (`allConnectors`, `registerDefaultConnectors`); system_one group (`resolveClassifier`); protocols; tools (type only). npm `ioredis`, `@qdrant/js-client-rest`, `@zilliz/milvus2-sdk-node`, `@temporalio/client`, all as optional peers loaded via dynamic import.
- **Acceptance:**
  - The 5 `test_session_health_metric.py` health tests pass.
  - The `tests/conftest.py` `container` fixture equivalent works.
  - `test_connectors_wiring.py` (5) passes for the connectors group.
  - The `test_memory_background_write.py` container shutdown ordering (drain before memory close) passes.
  - New `container.test.ts` passes: lazy init flags, `enable_*` gating, set/has, the LLM error message, shutdown order with shared on/off, 5 s timeouts nulling references (fake timers), `reset()` replacing the registry, the system-one classifier never caching null, `reset_container` calling the global resets, locator registration.
  - New `health.test.ts` passes: every message/detail in §3.9 with mocked clients, timeout via fake timers, overall-status table, the milvus/qdrant key switch.
- **Effort:** 8–10 h.

### 06-observability-core-WP8: lifecycle and core barrel
- **Files:** `core/lifecycle.py` (814), `core/__init__.py` (54) → `packages/runtime/src/lifecycle.ts`, `packages/runtime/src/core/index.ts`, `packages/runtime/src/compat.ts`. 868 lines.
- **Depends on:** WP7; temporal group (`getTemporalClient().connect/disconnect/is_connected`, `getWorkerManager().is_running/stop`); memory group (`initializeGlobalMemory`, `getGlobalMemoryClient`); session group (`initializeGlobalSessionClient`, `getGlobalSessionClient`).
- **Acceptance:**
  - New `lifecycle.test.ts` passes:
    - `validate_configuration` matrix, with messages that name fields and never values (the `test_log_canary` case).
    - The state machine: double init, init in progress, fail_on_unhealthy both for config and for health.
    - Component tracking.
    - Shutdown callback timeout.
    - Shutdown order (observability flush/shutdown only when not shared; temporal; container; global memory).
    - Signal-handler registration guarded per runtime.
    - The async-dispose error when failing with fail_on_unhealthy.
    - The `get_lifecycle_manager` first-call args.
  - The `test_issue03` lifecycle case passes as the comment check, or is recorded as dropped.
  - The core barrel exports exactly the 16 `__all__` names, with the `ConfigurationError`/`ConfigValidationIssue` alias.
- **Effort:** 5–6 h.

**Order:** WP1 → WP2 → WP3 → WP4 → WP5. WP6 can run in parallel after WP3 and WP4. WP7 runs after WP4 plus the llm, memory, session, connectors and system_one interfaces. WP8 runs after WP7 plus temporal. Total about 47–62 agent-hours for 9,321 Python lines.
