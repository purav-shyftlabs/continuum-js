# 07 — Temporal, System One, Evaluation, package root

Group scope (35 Python files, 7,639 lines, all read in full):

- `src/continuum/temporal/` — 10 files + `workflows/` 5 files (2,826 lines)
- `src/continuum/system_one/` — 6 files + `backends/` 5 files (1,745 lines)
- `src/continuum/evaluation/` — 8 files (2,819 lines)
- `src/continuum/__init__.py` (445 lines)

Target npm packages (pnpm workspace, ESM + CJS via tsup, `"engines": {"node": ">=22"}`):

| Package | Dir | Runtime deps | Edge/browser |
|---|---|---|---|
| `@shyftlabs/continuum-system-one` | `packages/system-one` | `zod`. Optional peers: `@huggingface/transformers` (local NLI), `onnxruntime-node` (Laya, not verified), `vitest` (only for the `./testing` subpath) | Core layer, typed_wire and Jev/OpenRouter work on edge (they use `fetch` only). Local NLI and Laya need Node. |
| `@shyftlabs/continuum-temporal` | `packages/temporal` | `zod`. Peers: `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow`, `@temporalio/activity`, `@temporalio/common` | Subpath `./types` (zod + `isAuthorized`) works anywhere. Everything else is Node only, because the Temporal worker uses a native Rust core. |
| `@shyftlabs/continuum-evaluation` | `packages/evaluation` | `zod`. Optional peers: `deepeval` (TS beta 0.9.x), `langfuse`, `openai` (scripts only) | Types work anywhere. The evaluators work wherever the LLM client works. The scripts are Node only. |
| `continuum` (umbrella) | `packages/continuum` | every `@shyftlabs/continuum-*` package except temporal, which is an optional peer | Follows its dependencies |

Conventions used throughout this document. They must match the conventions in the other group plans; where they conflict, the cross-group conventions doc wins.

- Classes are PascalCase. Functions and methods are camelCase (`getAgentRegistry`, `parseStep`, `isAuthorized`).
- Fields of wire or serialized data models keep their **snake_case** names exactly (`agent_name`, `request_id`, `step_results`, `case_id`, `overall_score`). These objects cross Temporal payloads, Langfuse and JSON files that Python also reads.
- Temporal signal, query, activity and workflow-type names stay **byte-identical** to Python: `submit_approval`, `request_tool_approval`, `cancel_workflow`, `inject_input`, `get_status`, `get_approval_decision`, `get_pending_approvals`, `run_agent_activity`, `send_notification_activity`, `AgentWorkflow`, `SequentialAgentWorkflow`, `ParallelAgentWorkflow`, `LoopAgentWorkflow`.
- "py-compat helpers" means `packages/core/src/utils/pycompat.ts`. If the core group has not delivered it, WP1 creates it. It contains:
  - `pyRepr(value)`: Python `repr`/`str` of str, list, dict, None, True/False, int and float.
  - `pyJsonDumps(value, {ensureAscii=true, sortKeys=false, default?})`: Python `json.dumps` with the default separators `", "` and `": "`. `ensure_ascii` escapes characters above U+007F as `\uXXXX`, using surrogate pairs.
  - `pyIsoformatUtc(date)`: Python `datetime.now(UTC).isoformat()`, which looks like `2026-12-09T10:11:12.345000+00:00`. When the microseconds are 0, the fraction is left out.
  - `pyFloatStr(n)`: Python `str(float)`, for example `10.0`, `0.25` or `1e-05`.
  - `pyTypeName(value)`: maps a JS value to a Python type name (`str`, `int`, `float`, `bool`, `NoneType`, `list`, `dict`).
  - `hex12()`: `crypto.randomUUID().replaceAll('-', '').slice(0, 12)`. It is the equivalent of `uuid.uuid4().hex[:12]`.

---

## 1. Overview

### 1.1 What the group does

**Temporal** (`continuum.temporal`). An optional integration that runs any registered `BaseAgent` as a durable Temporal activity. Its parts:

- `AgentRegistry`: agents keyed by name, a runner factory and a notification handler.
- Two activities: `run_agent_activity` and `send_notification_activity`.
- A generic declarative `AgentWorkflow`. It handles five step types (agent, approval, parallel, conditional, wait) and offers human-in-the-loop approval with an approver allow-list. Ad-hoc tool-call approvals raised from inside an activity arrive through a signal and are read back through a query.
- Three convenience workflows: Sequential, Parallel and Loop.
- A `TemporalClient` wrapper, a `WorkerManager`, and a `HumanInLoopManager` that approves, rejects, escalates and queries.
- An approval adapter (`temporal_tool_approval`, `temporal_approval_handler`). It plugs into `AgentConfig.approval_handler`, so a tool call blocks inside its activity while a reviewer answers through the workflow.
- Pure parts that work without the Temporal runtime: types, `is_authorized`, config, exceptions and the registry. These must import even when `temporalio` is absent.

**System One** (`continuum.system_one`). Fast typed classifiers that are not LLMs. A *state* (text or JSON) plus named typed *questions* (binary, choice, score) produce one probability distribution per question. Its parts:

- The shared layer `classify()`, which does the following:
  - checks the kill switch;
  - checks egress against the data-label policy;
  - fills in question kinds a backend lacks (score → choice → binaries);
  - JSON-encodes state for text-only backends;
  - batches questions by `max_questions`;
  - validates and normalises every distribution, and merges usage;
  - attaches provenance.
- The registry, which maps spec prefixes `jev:`, `openrouter:`, `local:`, `laya:` and `laya-mlx:` to backends, loads plugins from entry points, caches instances per spec, falls back to the container, then to settings, and provides `require_backend`.
- Backends:
  - Jev, an HTTP backend (TypeSafe `/v1/systemone`);
  - Jev through OpenRouter (`/alpha/decisions`);
  - a local NLI cross-encoder;
  - Laya and Laya-MLX, in-process models.
- A shared `typed_wire` translation, used by both Jev and Laya.
- `SystemOneContract`, a shipped contract test suite that third-party adapters can reuse.
- The opt-in seams live in the agent group (router, loop, approval, reflection, supervised and the quality gate). They call this layer.

**Evaluation** (`continuum.evaluation`). Its parts:

- Types: `EvalCase`, `CriterionScore`, `EvalResult`, `EvalStatus`.
- `EvaluatorAgent`, a native LLM-as-judge agent. It makes one LLM call per criterion and is usable as a workflow agent through `execute()`.
- `LangfuseDatasetClient`: dataset create/ensure, case upload, run linking, score upload and case fetch.
- Optional evaluators: `DeepEvalEvaluator` and `RagasEvaluator`.
- Two project-specific dataset scripts, `build_golden_dataset.py` and `generate_eval_dataset.py`. They are TaxPilot RAG scripts that use docker psql, OpenAI and the SSE RAG API.

**Root** (`continuum/__init__.py`). Re-exports the public API of every group, reads `settings`, and resolves `__version__` from the distribution metadata. The MCP tools block and the Temporal block are wrapped in `try/except ImportError`.

### 1.2 Public API (every exported name)

**`continuum.temporal.__all__`** (pure names import without the extra; names marked † exist only when `temporalio` is installed):

- Core: `TemporalClient`†, `get_temporal_client`†, `reset_temporal_client`†, `TemporalConfig`, `AgentRegistry`, `get_agent_registry`, `reset_agent_registry`, `WorkerManager`†, `get_worker_manager`†, `reset_worker_manager`†
- HITL: `HumanInLoopManager`†, `ApprovalNotificationConfig`†
- Tool approval: `temporal_tool_approval`†, `temporal_approval_handler`†. These are deliberately guarded even though they do not import temporalio at module level. Without the extra they would defer every approval forever.
- Types: `StepType`, `AgentStep`, `ApprovalStep`, `ParallelStep`, `ConditionalStep`, `WaitStep`, `WorkflowStep`, `parse_step`, `AgentActivityParams`, `AgentActivityResult`, `NotificationParams`, `ApprovalRequest`, `ApprovalDecision`, `WorkflowInput`, `WorkflowResult`
- Activities: `run_agent_activity`†, `send_notification_activity`†
- Workflows: `AgentWorkflow`†, `SequentialAgentWorkflow`†, `ParallelAgentWorkflow`†, `LoopAgentWorkflow`†
- Exceptions: `TemporalError`, `TemporalConnectionError`, `TemporalWorkflowError`, `TemporalActivityError`, `AgentNotRegisteredError`, `ApprovalTimeoutError`, `WorkflowCancelledError`
- `is_authorized` is **not** in `__all__`. It is imported from `continuum.temporal.types` by tests, so export it from the `./types` subpath.
- Not in `__all__` but public by module path: `SequentialWorkflowInput`, `ParallelWorkflowInput`, `LoopWorkflowInput` (in the workflow modules).
- `continuum.temporal.workflows.__all__` = `AgentWorkflow`, `SequentialAgentWorkflow`, `ParallelAgentWorkflow`, `LoopAgentWorkflow`.

**`continuum.system_one.__all__`**: `ENTRY_POINT_GROUP`, `Answer`, `BinaryAnswer`, `BinaryQuestion`, `ChoiceAnswer`, `ChoiceQuestion`, `ISystemOneClassifier` (re-exported from `continuum.protocols`), `Provenance`, `Question`, `ScoreAnswer`, `ScoreQuestion`, `State`, `SystemOneAccessDeniedError`, `SystemOneBackendError`, `SystemOneCapabilities`, `SystemOneCapabilityError`, `SystemOneDisabledError`, `SystemOneError`, `SystemOneNotConfiguredError`, `SystemOneRawResult`, `SystemOneResponse`, `SystemOneResponseError`, `SystemOneTimeoutError`, `classify`, `create_classifier`, `egress_resource`, `register_backend`, `require_backend`, `resolve_classifier`, `system_one_disabled`.

Public by module path:

- `registry.clear_classifier_cache` (used by tests)
- `registry.BackendFactory`
- `types.QuestionKind`, `types.QuestionContent`
- `testing.SystemOneContract`, `testing.REFERENCE_STATE`
- `backends.jev.JevClassifier`, `backends.jev.JevOpenRouterClassifier`
- `backends.local_nli.LocalNLIClassifier`, `backends.local_nli.DEFAULT_MODEL`
- `backends.laya.LayaClassifier`, `backends.laya.LayaMLXClassifier`, `backends.laya.DEFAULT_MODEL`, `backends.laya.DEFAULT_MLX_MODEL`
- `backends.typed_wire.to_wire`, `backends.typed_wire.parse_answers`, `backends.typed_wire.WIRE_TYPE`

**`continuum.evaluation.__all__`**: `EvalCase`, `CriterionScore`, `EvalResult`, `EvalStatus`, `EvaluatorAgent`, `create_evaluator_agent`, `LangfuseDatasetClient`, plus `DeepEvalEvaluator` when `deepeval` is importable and `RagasEvaluator` when `ragas` and `datasets` are importable.

Public by module path:

- `evaluator_agent._parse_json_response` and `_ParseError` (tested)
- `build_golden_dataset` / `generate_eval_dataset`: `ALLOWED_SOURCE_TYPES`, `_require_known_source_type`, `SAMPLE_TARGETS` (tested)

**`continuum.__all__`** (root, 168 names). `__version__` and `settings`, then the following groups:

| Group | Names |
|---|---|
| Core | `OrchestratorLifecycle`, `get_lifecycle_manager`, `initialize_orchestrator`, `shutdown_orchestrator`, `HealthCheck`, `HealthCheckResult`, `HealthStatus`, `get_health_checker`, `check_all_health`, `validate_configuration`, `Container`, `ContainerConfig`, `get_container`, `reset_container` |
| Logging | `setup_logging`, `get_logger`, `logger_for_module`, `LogContext`, `LogLevel` |
| Exceptions | `OrchestratorError`, `ConfigurationError`, `ValidationError`, `ObservabilityError`, `LangfuseError`, `TracingError`, `NetworkError`, `ProviderError`, `ErrorCategory`, `ErrorSeverity`, `wrap_exception` |
| LLM | `LLMClient`, `LLMConfig`, `CompressionStrategy`, `CompressionResult`, `ContextManagementConfig`, `ProgressiveContextManager`, `get_progressive_context_manager` |
| Memory | `MemoryClient`, `get_global_memory_client`, `initialize_global_memory`, `IntelligentMemoryClient`, `IntelligenceConfig`, `MemoryConfig`, `MemoryScope`, `MemoryIsolationLevel`, `ScopeDefinition`, `register_scope`, `get_scope_definition`, `list_scopes`, `is_scope_registered`, `MemoryEntry`, `MemorySearchResult`, `MemoryAddResult`, `MemoryMetadata`, `MemoryFilter`, `BaseMemoryProvider`, `create_provider`, `get_provider_class`, `list_providers`, `register_provider` |
| Session | `SessionClient`, `SessionConfig`, `get_global_session_client`, `initialize_global_session_client` |
| Observability | `ObservabilityConfig`, `TracingManager`, `Trace`, `Span`, `GenerationSpan`, `SpanLevel`, `observe`, `trace_tool`, `trace_agent`, `MetricsCollector`, `ErrorReporter`, `ErrorReportingContext`, `report_error`, `report_exception` |
| Tools (MCP, optional) | `MCPServer`, `MCPServerSse`, `MCPServerSseParams`, `MCPServerStdio`, `MCPServerStdioParams`, `MCPServerStreamableHttp`, `MCPServerStreamableHttpParams`, `MCPUtil`, `ToolExecutor`, `ToolFilter`, `ToolFilterCallable`, `ToolFilterContext`, `ToolFilterStatic`, `create_static_tool_filter` |
| Agent | `BaseAgent`, `AgentRunner`, `create_agent`, `agent_as_tool`, `RouterAgent`, `SequentialAgent`, `ParallelAgent`, `LoopAgent`, `ReflectionAgent`, `create_router_agent`, `create_sequential_agent`, `create_parallel_agent`, `create_loop_agent`, `create_planner_agent`, `create_reflection_agent`, `generate_critique_prompt`, `PlannerAgent`, `PlanningConfig`, `ReflectionConfig`, `HandoffManager`, `Handoff`, `HandoffData`, `HandoffResult`, `RunStateManager`, `get_global_state_manager`, `AgentResponse`, `AgentEvent`, `EventType`, `ResponseStatus`, `RunStatus`, `RunState`, `RunContext`, `Route`, `TerminationConfig`, `TerminationType`, `MergeStrategy`, `FailStrategy`, `AgentMemoryScope` (alias of `continuum.agent.MemoryScope`), `AgentConfig`, `AgentMemoryConfig`, `RunnerConfig`, `AgentError`, `AgentExecutionError`, `MaxTurnsExceededError`, `HandoffError` |
| Temporal (optional) | `TemporalClient`, `TemporalConfig`, `WorkerManager`, `AgentRegistry`, `get_agent_registry`, `get_temporal_client`, `get_worker_manager`, `HumanInLoopManager`, `AgentStep`, `ApprovalStep`, `ParallelStep`, `WorkflowInput`, `WorkflowResult`, `ApprovalRequest`, `ApprovalDecision`, `AgentWorkflow`, `run_agent_activity` |

Quirks of the root:

- The root also imports `HandoffManager`, `RunStateManager` and the evaluation names `CriterionScore`, `EvalCase`, `EvalResult`, `EvalStatus`, `EvaluatorAgent`, `LangfuseDatasetClient`, `create_evaluator_agent`. **The evaluation names are imported but NOT listed in `__all__`.** They are still attributes of the module. In TS, export them, because a named export is harmless.
- The memory, LLM and similar names that are imported but missing from `__all__` are also exported in TS.
- In Python, the temporal names in `__all__` are missing at runtime when the extra is absent. The block imports `TemporalClient`, which raises `ImportError`, and that skips the whole block, `AgentRegistry` included.

### 1.3 Internal dependencies on other groups

| From this group | Needs (Python module → TS owner group) |
|---|---|
| temporal/config | `continuum.config.settings` (keys `temporal_*`) → core/config group |
| temporal/exceptions, system_one/exceptions | `continuum.exceptions` (`OrchestratorError`, `ErrorCategory`, `ErrorSeverity`, `ConfigurationError`, `ProviderError`, `PolicyDeniedError` marker) → core group |
| temporal/client | `continuum.connectors.temporal.TemporalConnector`, which owns TLS, API key and the data converter → connectors group. TS needs it to return **both** a `@temporalio/client` `Client` and a `NativeConnection` factory for the worker. |
| temporal/registry, activities | `continuum.agent.base.BaseAgent`, `continuum.agent.runner.AgentRunner` (`runner.run({agent, input, session_id, user_id, metadata, tags})`), `AgentResponse` (`content`, `status.value`, `structured_output.model_dump()`, `usage.{prompt,completion,total}_tokens`, `agents_used`, `error`) → agent group |
| temporal/approval_adapter | `continuum.agent.approval` (`ToolApprovalDecision{approved, deferred, reason, reviewer}`, `ToolApprovalHandler`, `ToolApprovalRequest{tool_name, arguments, data_labels, agent_name, run_id}`) → agent group. **New cross-group requirement:** the TS `ToolApprovalHandler` signature must accept an optional `{ signal?: AbortSignal }`, because Python's cancellation of the `approval_timeout` task must become an abort. |
| temporal/worker, client | `continuum.logging.get_logger` → core/logging |
| system_one/registry, layer, jev | `settings.system_one_backend`, `system_one_disabled`, `system_one_timeout_seconds`, `typesafe_api_key`, `typesafe_base_url`, `openrouter_api_key`, `openrouter_base_url`; `continuum.core.container.get_container()` (`.system_one_classifier`, `.has_system_one_classifier()`); `continuum.protocols.ISystemOneClassifier`; `continuum.logging` → core |
| system_one/layer | `continuum.security.policy_context.resolve_active_policy(None, None, None)`, which returns `(store, subject, labels)`, and `store.check(subjects, resource)`, which returns `{allowed, policy_name, denial_message}` → security group (AsyncLocalStorage-backed in TS) |
| system_one/backends/jev | `continuum.__version__` (User-Agent) → umbrella/version module. In TS, import `VERSION` from a generated `packages/core/src/version.ts` to avoid a cycle. |
| evaluation/evaluator_agent | `BaseAgent`, `AgentConfig`, `AgentMemoryConfig`, `AgentResponse`, `ResponseStatus`, `TokenUsage` (with `.add`), `RunContext`, `AgentRunner`, `AgentConfigurationError` → agent group; `get_container().llm_client.chat(messages, config=LLMConfig(model, temperature, max_tokens), auto_session=False)` → llm/core; `settings.default_llm_model` |
| evaluation/langfuse_datasets | `get_container().langfuse_client`. The wrapper exposes `get_dataset`, `create_dataset`, `create_dataset_item`, `score`, and `.client`/`._client` for the raw SDK → observability group |
| root `__init__` | every group's public API |

### 1.4 What other groups depend on in this group

- **core/container** (`core/container.py:450`) calls `system_one.registry.resolve_classifier(settings.system_one_backend)` lazily to build `container.system_one_classifier`. So `createClassifier`/`resolveClassifier` must stay **synchronous** (see §4).
- **core/lifecycle** (`core/lifecycle.py:460, 676, 687`) uses `get_temporal_client` and `get_worker_manager` (connect, start and stop at init/shutdown when `temporal_enabled`). In TS it uses a dynamic `import('@shyftlabs/continuum-temporal')` inside a try, so core has no hard dependency.
- **connectors/temporal** imports `TemporalConfig` and `TemporalConnectionError`. Ship these from `@shyftlabs/continuum-temporal/types` (pure, no `@temporalio`) to avoid a cycle. Alternatively, the connector lives in the temporal package.
- **agent group** uses `continuum.system_one`:
  - `agent/workflow/router.py`, `loop.py`: `classify`, the question types, `require_backend`, `SystemOneError`, `system_one_disabled`
  - `reflection.py`, `supervised.py`: `require_backend`
  - `_quality_gate.py`: `BinaryQuestion`, `SystemOneError`, `classify`, `system_one_disabled`
  - `agent/system_one_approval.py`
  - `agent/config.py`, `agent/types.py`: type references
- **agent group**, and users, wire `temporal_tool_approval()` into `AgentConfig.approval_handler`.
- **protocols** (`continuum.protocols.ISystemOneClassifier`) is defined in core but describes this group's backends.
- Tests in the agent group (`test_router_system_one.py`, `test_loop_system_one.py`, `test_approval_system_one.py`, `test_workflow_system_one_gate.py`, `test_workflow_judge_calls.py`, `test_tool_approval_wiring.py`) rely on the system-one layer and the temporal workflow source. They must keep passing once this group lands.

---

## 2. File-by-file table

Legend for the Python-construct column:

- dc = dataclass
- fdc = frozen dataclass
- pyd = pydantic BaseModel
- lock = `threading.Lock`
- ctx = contextvars

| python path | lines | purpose | target TS path | key classes/functions | Python-specific constructs → TS | external deps → JS | diff | notes/risks |
|---|---|---|---|---|---|---|---|---|
| `src/continuum/__init__.py` | 445 | Root re-export barrel, `__version__` | `packages/continuum/src/index.ts`, plus `packages/continuum/src/temporal.ts` (subpath `continuum/temporal`) | re-exports, `__version__` | `try/except ImportError` optional blocks → static ESM re-exports; MCP from `@shyftlabs/continuum-tools`; Temporal runtime names behind the subpath `continuum/temporal` (ESM cannot re-export conditionally). `importlib.metadata.version("shyftlabs-continuum")` with fallback `"0.0.0+unknown"` → `export const __version__ = VERSION` from a build-generated `version.ts` (fallback `"0.0.0+unknown"`). `from continuum.agent import MemoryScope as AgentMemoryScope` → `export { MemoryScope as AgentMemoryScope } from '@shyftlabs/continuum-agent'` (and memory's `MemoryScope` stays `MemoryScope`). | none | S (M once all groups exist) | Lands last. Pure temporal types (`AgentStep`, `ApprovalStep`, `ParallelStep`, `WorkflowInput`, `WorkflowResult`, `ApprovalRequest`, `ApprovalDecision`, `TemporalConfig`) and `AgentRegistry`/`getAgentRegistry` can come from `@shyftlabs/continuum-temporal/types` and `/registry` in the main index. `TemporalClient`, `WorkerManager`, `HumanInLoopManager`, `AgentWorkflow`, `runAgentActivity`, `getTemporalClient` and `getWorkerManager` come only from `continuum/temporal`. Export the evaluation names too (Python imports them at root). |
| `temporal/__init__.py` | 136 | Package barrel; pure vs guarded runtime imports | `packages/temporal/src/index.ts` (runtime), `packages/temporal/src/types/index.ts` (pure subpath `./types`) | — | `try/except ImportError` → split into two entry points: `@shyftlabs/continuum-temporal/types` (types, config, exceptions, `isAuthorized`, registry; no `@temporalio`) and `@shyftlabs/continuum-temporal` (everything; peers `@temporalio/*`). Importing the root without the peers fails with an ERR_MODULE_NOT_FOUND that names `@temporalio/client`. That is the TS form of "absent rather than inert" for `temporalToolApproval`. | temporalio → @temporalio/* | S | The test `test_approval_exports` asserts that `temporal_tool_approval` is absent without the extra. In TS: `./types` must NOT export `temporalToolApproval`/`temporalApprovalHandler`. |
| `temporal/config.py` | 50 | `TemporalConfig` dataclass + `from_settings` | `packages/temporal/src/types/config.ts` | `TemporalConfig`, `TemporalConfig.fromSettings()` | dc with defaults → class with a constructor taking `Partial<TemporalConfigFields>`; `@classmethod` → static. | — | S | Defaults: `enabled=false`, `host="localhost:7233"`, `namespace="default"`, `tls=false`, `api_key=null`, `task_queue="orchestrator-agents"`, `enable_human_in_loop=true`, `approval_timeout_seconds=86400`, `workflow_execution_timeout=604800`, `activity_start_to_close_timeout=300`, `activity_retry_max_attempts=3`. Field names stay snake_case. Only `task_queue` and `workflow_execution_timeout` are read inside this group; the others are read by the connector or unused. Keep them all. |
| `temporal/types.py` | 204 | Pydantic payload models, `parse_step`, `is_authorized` | `packages/temporal/src/types/models.ts` | `StepType`, `AgentStep`, `ApprovalStep`, `ParallelStep`, `ConditionalStep`, `WaitStep`, `WorkflowStep`, `parseStep`, `AgentActivityParams`, `AgentActivityResult` (+ `fromAgentResponse`), `NotificationParams`, `ApprovalRequest`, `ApprovalDecision`, `isAuthorized`, `WorkflowInput`, `WorkflowResult` | pyd → zod schemas + `z.infer` types + a small `Model.parse()` wrapper (`model_validate` → `schema.parse`, `model_dump` → plain object with every field present, nulls included). `str, Enum` → `const StepType = {AGENT:'agent',...} as const` + union. `Literal["agent"]` default → `z.literal('agent').default('agent')`. `Field(default_factory=…)` → `.default(() => …)`. `Field(ge=1, le=604800)` → `.int().min(1).max(604800)`. `Field(max_length=2_000_000)` → refine on **code-point** length (`[...s].length`). `datetime.now(UTC).isoformat()` → `pyIsoformatUtc(new Date())`. `hasattr(resp.status,'value')` → `typeof status === 'object' && 'value' in status ? status.value : String(status)`. | pydantic → zod | M | Pydantic lax mode coerces numeric strings into int fields (`timeout`, `retries`, `step_index`, `duration_seconds`). Mirror this with `z.preprocess` for int fields only, so a payload a Python client sends never fails in TS. Unknown keys are ignored (pydantic default `extra='ignore'`), and zod's default strip matches. `parse_step(non-dict)` raises `AttributeError` in Python; in TS throw `TypeError` with the message `'<pytype>' object has no attribute 'get'`. Unknown type: `Unknown step type: ${pyRepr-ish}`. Python prints `None` for a missing type, so emit `None`, not `undefined`. |
| `temporal/exceptions.py` | 164 | Temporal error hierarchy | `packages/temporal/src/types/exceptions.ts` | `TemporalError`, `TemporalConnectionError`, `TemporalWorkflowError`, `TemporalActivityError`, `AgentNotRegisteredError`, `ApprovalTimeoutError`, `WorkflowCancelledError` | Class attributes `default_*` → `static defaultMessage/defaultErrorCode/defaultCategory/defaultSeverity`, following the core `OrchestratorError` port. `**kwargs` with `context` popped → options object `{context?, ...rest}`; merge the keyword fields into `context` only when truthy (`host`, `namespace`, `workflow_id`, `workflow_type`, `activity_name`, `agent_name`, `request_id`). `available_agents` and `timeout_seconds` are added when `!= null`, so `[]` and `0` are kept. | — | S | Codes and messages are listed in §3.6. |
| `temporal/registry.py` | 122 | Global agent registry + runner factory + notification handler | `packages/temporal/src/types/registry.ts` (pure; no @temporalio) | `AgentRegistry` (`register`, `registerMany`, `get`, `listAgents`, `setRunnerFactory`, `getRunner`, `setNotificationHandler`, `getNotificationHandler`, `clear`), `getAgentRegistry`, `resetAgentRegistry` | `threading.Lock` → none (single-threaded event loop; keep method atomicity by having no `await` inside). Double-checked locking singleton → module `let`. `TYPE_CHECKING` imports → `import type`. The lazy `from continuum.agent.runner import AgentRunner` default → `getRunner` is sync, so use a static `import { AgentRunner }` from `@shyftlabs/continuum-agent` (a peer dependency). The registry file is then not agent-free; keep it in `./types` only if that does not create a cycle with the agent group, otherwise move it to `src/registry.ts`. | — | S | `get()` error: message `Agent '<name>' is not registered`, context `agent_name`, `available_agents` (insertion order). `setRunnerFactory` resets the cached runner. `clear()` resets agents, runner, factory and handler. Under worker_threads, each thread gets its own registry. Document this. |
| `temporal/activities.py` | 85 | The two Temporal activities | `packages/temporal/src/activities.ts` | `run_agent_activity` (export name **and** registered activity name), `send_notification_activity`; TS camelCase aliases `runAgentActivity`, `sendNotificationActivity` | `@activity.defn` → register through the worker `activities` object `{ run_agent_activity, send_notification_activity }`, where the key is the name. `activity.heartbeat(msg)` → `Context.current().heartbeat(msg)`. The `asyncio.create_task` heartbeat loop every 15 s → `setInterval(() => ctx.heartbeat(...), 15_000)` cleared in `finally`. Activity cancellation → `Context.current().cancellationSignal`; abort the runner if the agent API accepts a signal. `activity.logger` → `Context.current().log`. | @temporalio/activity | S | **Never throws.** Every exception becomes `{content:'', status:'error', error:String(e.message), agents_used:[agent_name]}`, so Temporal never retries a failed agent run. `metadata`/`tags` are passed as `undefined` when empty (Python `x if x else None`). The heartbeat detail strings are `Running agent: <name>` and `Agent <name> running (turn ~<n>)`. With no handler, the notification activity logs a warning `No notification handler configured; approval notification dropped`. The handler is awaited with the `NotificationParams` object. |
| `temporal/client.py` | 168 | Thin wrapper over the Temporal client | `packages/temporal/src/client.ts` | `TemporalClient` (`connect`, `disconnect`, `isConnected`, `rawClient`, `startWorkflow`, `runAgentWorkflow`, `signalWorkflow`, `queryWorkflow`, `cancelWorkflow`, `getWorkflowResult`, `getWorkflowHandle`), `getTemporalClient`, `resetTemporalClient` | `@property` → getter. `timedelta` → ms number or `Duration` string. The `**kwargs` passthrough → `opts` spread into `client.workflow.start(type, {args:[arg], workflowId, taskQueue, workflowExecutionTimeout, ...rest})`. `AgentWorkflow.run` reference → the workflow type string `'AgentWorkflow'`. Clearing the Rust bridge in `disconnect` → `await this._client.connection.close()` inside a try that logs at debug. The lock singleton becomes a module `let`. | @temporalio/client | M | The default id is `workflow-<16 hex>` (`uuid4().hex[:16]`). The default queue comes from config, and the default execution timeout is `config.workflow_execution_timeout` s. `rawClient` with no connection throws `TemporalConnectionError("Not connected to Temporal server")`. `signalWorkflow(id, name, arg?)`: Python always sends `arg`, even `None`. TS sends `args: arg === undefined ? [] : [arg]`, so `null` is still sent when explicit. `getWorkflowResult(id, resultType?)` ignores `resultType`, as in Python. `getWorkflowHandle` is async in Python, so keep it returning a Promise. Log lines: `Started workflow %s on queue %s`, `Disconnected from Temporal`. |
| `temporal/worker.py` | 151 | Worker lifecycle with built-in + custom workflows/activities | `packages/temporal/src/worker.ts` | `WorkerManager` (`start`, `stop`, `registerWorkflow`, `registerActivity`, `isRunning`), `getWorkerManager`, `resetWorkerManager` | `Worker(client, task_queue, workflows=[classes], activities=[fns])` → `await Worker.create({ connection: NativeConnection, namespace, taskQueue, workflowsPath, activities })`. Workflow classes cannot be passed in TS: workflows are bundled by path. So `registerWorkflow(cls)` becomes `registerWorkflowsModule(path: string)`. The manager then builds a generated entry file that does `export * from '@shyftlabs/continuum-temporal/workflows'` and `export * from '<each path>'` in a temp dir, and points `workflowsPath` at it. `registerActivity(fn)` → `registerActivity(name, fn)` (an object key is required). `asyncio.create_task(worker.run())` → `this._runPromise = worker.run()`. `stop`: `worker.shutdown(); await this._runPromise.catch(() => {})`. | @temporalio/worker (native) | L | The log line `Temporal worker started on queue '%s' (%s workflows, %s activities)`: the counts are built-ins (4) plus custom. `start()` while running logs `Worker already running` and returns. The worker needs a `NativeConnection` (not the client `Connection`), which must come from the connectors group (`TemporalConnector.connectNative()`). Bun and Deno: the Temporal worker is not supported. Document this as Node-only. |
| `temporal/human_in_loop.py` | 131 | High-level approve/reject/escalate/query API | `packages/temporal/src/human-in-loop.ts` | `ApprovalNotificationConfig`, `HumanInLoopManager` (`approve`, `reject`, `submitDecision`, `getPendingApprovals`, `getWorkflowStatus`, `escalate`) | dc with `field(default_factory=list)` → class or interface with defaults. `handle.signal(AgentWorkflow.submit_approval, decision)` → `handle.signal(submitApprovalSignal, decision)`, with `defineSignal('submit_approval')` shared from `workflows/defs.ts`. `handle.query(AgentWorkflow.get_pending_approvals)` → `handle.query(getPendingApprovalsQuery)`. The lazy `import logging` → the module logger. | @temporalio/client | S | `reason || null`. `decided_at = pyIsoformatUtc(now)`. Escalate builds `{decision:'escalated', decided_by: escalate_to, reason: 'Escalated to <x>'}`. If an `escalation_handler` is set: fetch pending, call the handler with `ApprovalRequest.parse(entry)` for the matching id, otherwise warn with `Escalation: request_id '%s' not found in pending approvals for workflow '%s'. Available request_ids: %s` (Python list repr through `pyRepr`). Then always submit the decision. `ApprovalRequest.parse` of a tool-approval entry (no `step_index`) **fails** validation in Python too; keep that. The config fields `handler`, `webhook_url`, `timeout_seconds` (86400), `escalation_timeout` (7200) and `auto_approve_conditions` are unused; keep them. |
| `temporal/approval_adapter.py` | 269 | Tool-call approval from inside an activity via signal + polling query | `packages/temporal/src/approval-adapter.ts` | `temporalToolApproval({approvers, pollInterval})`, `temporalApprovalHandler(handle, {approvers, pollInterval, heartbeat})`, internal `_heartbeat`, `_activityWorkflowId`, `_temporalClient` | Lazy `from temporalio import activity` in try → `Context.current()` in try/catch (it throws outside an activity). `activity.info().workflow_id` → `Context.current().info.workflowExecution.workflowId`. `asyncio.sleep(poll)` → an abortable sleep. `except asyncio.CancelledError: raise` → when `signal.aborted`, rethrow `signal.reason`/AbortError and never turn it into a deferral. `json.dumps(args, default=str, sort_keys=True)` → `pyJsonDumps(args, {sortKeys:true, default:String})`. For test monkeypatching of `_activity_workflow_id` and `_temporal_client`: export a mutable `internals` object (`internals.activityWorkflowId`, `internals.temporalClient`) that the handler calls through, so `vi.spyOn(internals, ...)` works. | @temporalio/activity, @temporalio/client | M | Signal payload (dict, key order kept): `{request_id: 'tool-<hex12>', description: tool_name, context: <args json>, approvers: [...], data_labels: sorted([...])}`. Poll loop: heartbeat `awaiting approval for <tool>`, then query `get_approval_decision` with `request_id`. `approved` → `{approved:true, reviewer:decided_by}`. `rejected` → `{approved:false, reviewer, reason: reason \|\| 'A reviewer declined this action.'}`. `unknown` → deferred `The approval request did not reach a reviewer.`. Anything else, including `pending` and **`escalated`**, keeps polling (see §4). Default poll interval 2.0 s. A null handle throws `ValueError` → TS `TypeError` with the exact Python message. All deferral reason strings are listed verbatim in §3.4. |
| `temporal/workflows/__init__.py` | 15 | Workflow barrel | `packages/temporal/src/workflows/index.ts` (the **bundle entry** for the worker) | re-exports 4 workflows | — | @temporalio/workflow | S | This file is what `workflowsPath` points at. It must import only `@temporalio/workflow`, `./defs`, `../types/models` (zod) and workflow files. No Node built-ins, no logger from core, no registry. |
| `temporal/workflows/agent_workflow.py` | 622 | Generic declarative step workflow with HITL + tool approvals | `packages/temporal/src/workflows/agent-workflow.ts` (workflow fn `AgentWorkflow`) + `packages/temporal/src/workflows/agent-workflow-state.ts` (pure state machine class `AgentWorkflowState`) + `packages/temporal/src/workflows/defs.ts` (signal/query defs) | `AgentWorkflow` (signals `submit_approval`, `request_tool_approval`, `cancel_workflow`, `inject_input`; queries `get_status`, `get_approval_decision`, `get_pending_approvals`; `run`), `_run_agent_step`, `_run_approval_step`, `_run_parallel_step`, `_run_conditional_step`, `_current_workflow_id` | `@workflow.defn(sandboxed=False)` class → an exported async function `AgentWorkflow(input)` that creates `const s = new AgentWorkflowState()` and calls `setHandler(defs.submitApproval, (d) => s.submitApproval(d))` and so on. The **state class holds all handler logic**, so unit tests can drive it without Temporal, replacing Python's `AgentWorkflow.__new__` trick. The rest of the mapping: <br>• `workflow.execute_activity("run_agent_activity", params, start_to_close_timeout, retry_policy, heartbeat_timeout, result_type)` → `proxyActivities` cannot vary options per call, so create proxies per step with `proxyActivities<Acts>({startToCloseTimeout: step.timeout*1000, heartbeatTimeout: '60s', retry: {maximumAttempts: step.retries, initialInterval: '1s', backoffCoefficient: 2, maximumInterval: '60s'}}).run_agent_activity(params)` (a fresh proxy per call is cheap and deterministic). <br>• `workflow.start_activity` + `asyncio.gather` → `Promise.all` of the proxy calls (fail-fast, as gather). <br>• `workflow.wait_condition(fn, timeout)` + `except TimeoutError` → `const ok = await condition(fn, remainingMs); if (!ok) → timed out`. <br>• `workflow.now()` → `Date.now()` (deterministic in the sandbox). <br>• `workflow.uuid4().hex[:12]` → `uuid4().replaceAll('-','').slice(0,12)` from `@temporalio/workflow`. <br>• `workflow.sleep(s)` → `sleep(s*1000)`. <br>• `workflow.info().workflow_id` → `workflowInfo().workflowId`; `_current_workflow_id` catches outside a workflow and returns `""`. <br>• `workflow.logger` and the module `_logger` → `log` from `@temporalio/workflow`, injected into the state class as `logger` (default: `console`), so unit tests run without a workflow context. <br>• `import json as _json; json.dumps(parts)` → `pyJsonDumps(parts)` (ensure_ascii, `", "`/`": "` separators). The bundler must be able to bundle pycompat, so it must be pure with no Node imports. <br>• `except Exception` → `catch (e) { if (isCancellation(e)) throw e; ... }`, because Python's `CancelledError` is a BaseException and is not caught. | @temporalio/workflow | XL | Every rule is in §3.1. The source-text tests (`inspect.getsource` contains `initial_interval`, `backoff_coefficient`, `maximum_interval`, `is_authorized(step, decision)`, `while`, and exactly one `async def submit_approval`) become TS tests reading the `.ts` source with `fs.readFileSync(new URL(...))`. The assertions are adjusted to the TS identifiers `initialInterval`, `backoffCoefficient`, `maximumInterval`, `isAuthorized(step, decision)`, `while (`, and a single `submitApproval(` method in the state class. Keep those exact spellings in the code. |
| `temporal/workflows/sequential_workflow.py` | 193 | Run named agents in order with optional approval gates | `packages/temporal/src/workflows/sequential-workflow.ts` | `SequentialWorkflowInput`, `SequentialAgentWorkflow` (signals `submit_approval`, `cancel_workflow`; queries `get_status`, `get_pending_approvals`) | dc input → zod schema (snake_case fields, defaults). Handlers in a small state class. **`uuid.uuid4()` (non-deterministic in a workflow, a latent replay bug in Python) → workflow `uuid4()`.** This keeps the format `seq-approval-<hex12>`. | @temporalio/workflow | M | Fixed activity options: 300 s start-to-close, maximumAttempts 3, backoff 1 s/×2/60 s, heartbeat 60 s. The notification activity runs **after** the status is set to `waiting_for_approval` here; in AgentWorkflow it runs before. The approval info has **no `approvers` key**. Signals are not validated or authorized: the last decision wins, any request_id. Keep this for parity and note it in the risks. `get_status` → `{status, completed_steps}`. The cancelled result has no `approval_decisions`. `content = last_output`, which can be `""`, never null-coerced. |
| `temporal/workflows/parallel_workflow.py` | 111 | Run named agents concurrently and merge | `packages/temporal/src/workflows/parallel-workflow.ts` | `ParallelWorkflowInput`, `ParallelAgentWorkflow` (signal `cancel_workflow`, query `get_status`) | `asyncio.gather` → `Promise.all`. `str(parts)` (**Python dict repr**) → `pyRepr(parts)`. | @temporalio/workflow | S | The `structured` merge here produces a **Python repr** like `{'a': 'x'}` keyed by **agent_names[i]**. Duplicate names overwrite. AgentWorkflow instead produces JSON with collision suffixes. Byte-compat requires `pyRepr` with Python's quote-selection rules: single quotes unless the string contains `'` and no `"`; escape `\\`, `\n`, `\r`, `\t` and non-printables. `first_success` defaults to `""` if all fail. `cancel_workflow` sets a flag that is never read; keep it. Timeout per agent from the input (default 300), retries 3, heartbeat 60 s. `step_results` is returned with no approval_decisions. |
| `temporal/workflows/loop_workflow.py` | 209 | Repeat one agent until a termination phrase or max iterations | `packages/temporal/src/workflows/loop-workflow.ts` | `LoopWorkflowInput`, `LoopAgentWorkflow` (signals `submit_approval`, `cancel_workflow`; queries `get_status`, `get_pending_approvals`) | Same as sequential; `uuid.uuid4()` → workflow `uuid4()` (`loop-approval-<hex12>`). | @temporalio/workflow | M | Defaults: `max_iterations=10`, `termination_phrase="COMPLETE"`, `approval_per_iteration=false`, `approval_timeout=86400`. Termination is a case-insensitive substring check on `result.content \|\| ''`, using `.lower()` → `.toLowerCase()`. Note: Python `.lower()` and JS `toLowerCase()` differ for a few Unicode characters (e.g. `İ`), which is acceptable. The approval description is `Approve iteration {i+1} of {agent_name}`, gated at `iteration > 0`. `get_status` → `{status, iteration, completed_steps}`. |
| `system_one/__init__.py` | 89 | Barrel | `packages/system-one/src/index.ts` | re-exports | — | — | S | Also re-export the `ISystemOneClassifier` type from core protocols. |
| `system_one/types.py` | 211 | Question/answer/capability/provenance types | `packages/system-one/src/types.ts` | `QuestionKind`, `QuestionContent`, `State`, `BinaryQuestion`, `ChoiceQuestion`, `ScoreQuestion`, `Question`, `SystemOneCapabilities`, `SystemOneRawResult`, `BinaryAnswer`, `ChoiceAnswer`, `ScoreAnswer`, `Answer`, `Provenance`, `SystemOneResponse` (`binary`, `choice`, `score`) | fdc → classes with `readonly` fields and `Object.freeze(this)` at the end of the constructor. `ClassVar kind` → `static readonly kind` **and** an instance getter `get kind()`, because the layer reads `question.kind`. `__post_init__` validation → the constructor. `object.__setattr__(self,'labels',dict(...))` → copy into an **ordered** structure (see notes). `frozenset[QuestionKind]` → `ReadonlySet<QuestionKind>`. `@property probabilities` on BinaryAnswer → getter `{true: p, false: 1 - p}`. `TypeVar _A` / `_typed` → generic private method with a class token. | — | M | Errors (exact strings): <br>• `A System One question needs non-empty instructions.` (empty or whitespace string, or a falsy non-string such as `{}`, `[]`, `null`) <br>• `A ChoiceQuestion needs at least two labels.` <br>• `A ScoreQuestion needs at least two levels.` <br>All are `ValueError` → TS `RangeError`; tests check the type, so define and export `class ValueError extends Error` in core pycompat and use it. Accessor mismatch is a `TypeError` with the message `Answer '<qid>' is a <kind> answer, not <cls.kind>.`. **Label order:** JS objects reorder integer-like keys, so store `labels` as `ReadonlyMap<string, unknown>` (constructor accepts a `Map`, a `Record`, or entries). Expose `labels` as the Map and add `labelEntries()`. All iteration in the layer and backends uses insertion order. `ScoreAnswer.probabilities` → `Record<number, number>`; keys 0..n-1 are numeric-ordered anyway. Default `SystemOneCapabilities`: `max_questions=null`, `structured_state=true`, `egress='remote'`, `calibrated=false`. Field names are snake_case (`question_types`, `max_questions`, `structured_state`, `raw_confidence`, `latency_ms`, `filled_in`). |
| `system_one/exceptions.py` | 121 | System One error hierarchy | `packages/system-one/src/exceptions.ts` | `SystemOneError`, `SystemOneNotConfiguredError`, `SystemOneDisabledError`, `SystemOneCapabilityError`, `SystemOneResponseError`, `SystemOneBackendError`, `SystemOneTimeoutError`, `SystemOneAccessDeniedError` | **Multiple inheritance**: `NotConfigured(ConfigurationError, SystemOneError)`, `Backend(ProviderError, SystemOneError)`, `AccessDenied(SystemOneError, PolicyDeniedError-marker)`. TS: extend the concrete *first* base (`ConfigurationError`, `ProviderError`, `SystemOneError` respectively). Give `SystemOneError` a `static [Symbol.hasInstance](x){ return x?.[SYSTEM_ONE_BRAND] === true }` and set the brand in every subclass constructor, so `instanceof SystemOneError` holds for all of them. AccessDenied also sets core's policy-denied brand, using the mechanism core defines for `PolicyDeniedError`, so observability's `isPolicyDenied(e)` works. | — | M | Defaults follow Python MRO resolution: <br>• NotConfigured: code `SYSTEM_ONE_NOT_CONFIGURED`, category CONFIGURATION, severity HIGH (from ConfigurationError), `config_key` is put into context by the ConfigurationError constructor <br>• Backend: code `SYSTEM_ONE_BACKEND_ERROR`, category PROVIDER, `provider=backend` is put into context; `.status` and `.retry_after` are fields; `context.status` is set only when the status is not null <br>• Timeout: `SYSTEM_ONE_TIMEOUT`, category TIMEOUT <br>• Capability: `SYSTEM_ONE_CAPABILITY`, category VALIDATION <br>• Response: `SYSTEM_ONE_INVALID_RESPONSE`, category PROVIDER <br>• Disabled: `SYSTEM_ONE_DISABLED`, message `System One classification is disabled (SYSTEM_ONE_DISABLED)` <br>• base: `SYSTEM_ONE_ERROR`, `System One classification failed`, OrchestratorError defaults (INTERNAL/HIGH) <br>• AccessDenied: constructor `(resource, policyName?, denialMessage='', opts)`, message `Access denied: '<resource>' is blocked by policy` plus ` '<policy>'` when given; context `resource`, `policy_name`?, `denial_message`?; code `SYSTEM_ONE_ACCESS_DENIED`. |
| `system_one/registry.py` | 178 | Spec parsing, backend factories, entry-point plugins, caching, resolution | `packages/system-one/src/registry.ts` | `ENTRY_POINT_GROUP`, `BackendFactory`, `registerBackend`, `clearClassifierCache`, `createClassifier`, `resolveClassifier`, `requireBackend`, internal `_parse`, `_factoryFor`, `_cached`, `_BUILTIN` | `threading.Lock` → none. `importlib.import_module` lazy builtins → **static imports of the backend classes**: their heavy dependencies (transformers.js, onnxruntime) are dynamically imported only inside `_load()`, so creation stays sync and cheap. `importlib.metadata.entry_points(group=…)` → no TS equivalent. Use `loadSystemOnePlugins()` (async, called by core lifecycle init), which reads env `CONTINUUM_SYSTEM_ONE_PLUGINS="prefix=module-specifier#exportName,…"`, then each `package.json` `"continuum": {"systemOne": {"<prefix>": "<specifier>#<export>"}}` among direct dependencies, and registers each through `registerBackend`. `str.partition(':')` → split on the first `:` only. `sorted(_BUILTIN)` → `pyRepr([...keys].sort())`. `dict.setdefault` → `if (!m.has(k)) m.set(k, v); return m.get(k)`. | — | M | Spec format and error messages: §3.3. `_BUILTIN` keys (ordered as sorted in messages: `['jev', 'laya', 'laya-mlx', 'local', 'openrouter']`). `laya-mlx` stays registered (its loader throws NotConfigured, §4). `registerBackend` drops cached instances whose spec prefix (text before the first `:`) equals the prefix. `clearClassifierCache` clears **both** instances and runtime factories. `resolveClassifier(spec)`: if a spec is given → cached instance; else `getContainer().system_one_classifier`; else throw. `requireBackend(spec, {seam})` builds nothing. |
| `system_one/layer.py` | 312 | Shared `classify()` layer | `packages/system-one/src/layer.ts` | `systemOneDisabled`, `egressResource`, `classify`, `_enforceEgress`, `_plan`, `_scoreAsChoice`, `_choiceAsBinaries`, `_batches`, `_mergeUsage`, `_answer`, `_choiceDistribution`, `_get`, `_intKeys`, `_normalise` | `time.perf_counter` → `performance.now()`. `json.dumps(state, ensure_ascii=False, default=str)` → `pyJsonDumps(state, {ensureAscii:false, default:String})`. `isinstance(v, int\|float)` with `bool ⊂ int` → treat booleans as numbers 1 and 0 in `_normalise` for parity, and check `typeof v === 'boolean'` first in `_mergeUsage`. `math.isfinite` → `Number.isFinite`. `max(dist, key=…)` → first key with the strict maximum in insertion order. `int(k)` → `pyInt(k)` (accepts integers, integral floats, booleans, and strings matching `/^\s*[+-]?\d+(_\d+)*\s*$/`; anything else throws). `sorted(map(str, x))` → `pyRepr([...x].map(String).sort())`. The layer's lazy registry and security imports → static imports. Order of operations: §3.2. | — | L | The egress check runs **before** planning. A disabled check runs **before** classifier resolution. The empty-questions check runs first of all, as a `ValueError`: `classify() needs at least one question.`. Batches run **sequentially** (not in parallel) and in insertion order. `model` is the last non-empty `raw.model`, falling back to `classifier.model`. `latency_ms` covers backend calls only. |
| `system_one/testing.py` | 167 | Shipped adapter contract suite | `packages/system-one/src/testing.ts` (subpath `@shyftlabs/continuum-system-one/testing`, `vitest` as optional peer) | `REFERENCE_STATE`, `_REFERENCE_QUESTIONS`, `SystemOneContract` → `defineSystemOneContract(opts)` + `SystemOneContract` constants | A pytest mixin class with `test_*` methods → `export function defineSystemOneContract({ makeClassifier, makeFailingClassifier?, latencyBudgetMs = 500, latencyRuns = 5, referenceState = REFERENCE_STATE }, t = { describe, it, expect } from 'vitest')`, which registers the 7 tests **with the same names** (`test_declares_capabilities`, `test_names_itself`, `test_answer_keys_match_question_ids`, `test_probabilities_are_in_range_and_sum_to_one`, `test_undeclared_kinds_are_refused`, `test_failures_map_to_continuum_exceptions`, `test_meets_its_latency_budget`). Also export each check as a plain async function (`checkDeclaresCapabilities(classifier)` and so on). Then `test_contract_suite`'s "the suite catches a broken backend" tests can call a check and expect it to throw, with no nested vitest registration. | vitest (peer) | M | `_TOLERANCE=1e-3`. Score keys are compared after `pyInt`. Probabilities in [0,1] and finite. p95 index `min(n-1, ceil(0.95n)-1)` over sorted timings. For text-only backends with non-string state, Python uses `str(state)`; TS uses `pyRepr(state)` for parity. Undeclared kinds must throw `SystemOneCapabilityError`. Failures must throw a `SystemOneError`, and "did not raise" is a failure. Assertion messages are reproduced as in Python (§3.2). |
| `system_one/backends/__init__.py` | 1 | Docstring only | `packages/system-one/src/backends/index.ts` | (empty barrel) | — | — | S | Export nothing from the package root that pulls in optional deps. Backends are reachable at `@shyftlabs/continuum-system-one/backends/jev` etc. |
| `system_one/backends/typed_wire.py` | 93 | Typed-decision wire format shared by Jev and Laya | `packages/system-one/src/backends/typed-wire.ts` | `WIRE_TYPE`, `toWire`, `parseAnswers` | `float(x)` → `pyFloat(x)` (numbers, numeric strings including whitespace, `inf` and `nan`; booleans become 1 and 0; anything else throws). `except (KeyError, TypeError, ValueError, AttributeError)` → any throw inside the per-answer parse → `SystemOneResponseError`. | — | S | Wire shapes are in §3.5. Usage drops keys whose value is null. The model comes from `str(body.model or model)`. Raw confidence is kept only if the number is finite. `criteria` for binary is sent only if either criterion `is not None`; in TS, `!= null` covers both undefined and null. For choice, `dict(labels)` is serialized as an object in insertion order. For integer-like labels, build the JSON body with a serializer that preserves Map order (`pyJsonDumps` of the entries) rather than `JSON.stringify` of a plain object. |
| `system_one/backends/jev.py` | 235 | Jev HTTP backend + OpenRouter subclass | `packages/system-one/src/backends/jev.ts` | `JevClassifier`, `JevOpenRouterClassifier`, `_statusHint`, `_requestId`, `_retryAfter`, `_userAgent`, `_RETRYABLE` | `httpx.AsyncClient` → `fetch`, with the injected `client` option becoming `fetch?: typeof fetch` (tests pass a mock fetch, replacing `httpx.MockTransport`). The per-request `timeout=max(0.1, remaining)` → `AbortSignal.timeout(Math.max(0.1, remaining) * 1000)`. `httpx.TimeoutException` → `err.name === 'TimeoutError' \|\| 'AbortError'` from that signal. `httpx.HTTPError` → any other fetch rejection (TypeError "fetch failed"). `response.is_success` → `res.ok`. `response.json()` ValueError → `res.json()` rejection (read the text first and then `JSON.parse`, so an empty body is caught). `time.monotonic` → `performance.now()/1000`. `email.utils.parsedate_to_datetime` → `Date.parse` (an RFC 7231 date; NaN → null). `__repr__` → `toString()` and `[Symbol.for('nodejs.util.inspect.custom')]` returning `JevClassifier(model='…', endpoint='…')` (Python repr quotes). Keep the API key in a `#apiKey` private field so it never appears in `JSON.stringify`/inspect. | httpx → fetch | M | Headers, retry set and timing rules: §3.4. Class attributes are overridden by the subclass: `name`, `_default_model`, `_key_setting`, `_key_env`, `_base_url_setting`, `_path`, `_vendor`. Implement them as `static` plus instance getters, or as protected readonly fields initialised in each class. `retry_backoff_s = 0.25` is overridable per instance (tests set it to 0). Python bugs to keep: the timeout, connection and non-JSON messages hard-code `Jev` even for OpenRouter. The timeout message uses Python float formatting (`within 10.0s`), so use `pyFloatStr`. |
| `system_one/backends/local_nli.py` | 181 | In-process NLI cross-encoder backend | `packages/system-one/src/backends/local-nli.ts` | `LocalNLIClassifier`, `DEFAULT_MODEL`, `_text`, `_labelIndex` | sentence-transformers `CrossEncoder(model, device).predict(pairs, apply_softmax=True)` → transformers.js `AutoTokenizer.from_pretrained(model)` + `AutoModelForSequenceClassification.from_pretrained(model, {device})`. Tokenize pairs with `tokenizer(premises, {text_pair: hypotheses, padding: true, truncation: true})`, run the model, apply `softmax` per row. `threading.Lock` lazy load → a memoised `Promise` (`this._loading ??= this._load()`). `asyncio.to_thread(self._predict)` → plain `await` (onnxruntime-node runs inference off the JS thread); no worker_threads. `id2label` → `model.config.id2label`. Injectable `cross_encoder` → the option `crossEncoder: { predict(pairs): Promise<number[][]> \| number[][], config?: {id2label}, model?: {config:{id2label}} }`, so tests inject a fake exactly as in Python. | sentence-transformers → @huggingface/transformers (optional peer) | L | **Model availability:** `cross-encoder/nli-deberta-v3-small` publishes no ONNX weights. Map the default to `Xenova/nli-deberta-v3-small` (ONNX), but keep `DEFAULT_MODEL` **reported** as `cross-encoder/nli-deberta-v3-small` in `model` for trace parity. Use an internal alias table `{ 'cross-encoder/nli-deberta-v3-small': 'Xenova/nli-deberta-v3-small' }`; other ids are passed through. If loading fails because no ONNX file exists, throw `SystemOneNotConfiguredError` naming the ONNX requirement. Missing package → `The local System One backend needs sentence-transformers: pip install 'shyftlabs-continuum[embeddings]'.` becomes the TS text `The local System One backend needs @huggingface/transformers: npm install @huggingface/transformers.` (the test only checks the type and that the message names the dependency). Probability maths and label-index errors: §3.2. Small numeric differences between ONNX and PyTorch are acceptable; live tests use thresholds, not exact values. |
| `system_one/backends/laya.py` | 157 | Laya / Laya-MLX in-process backends | `packages/system-one/src/backends/laya.ts` | `LayaClassifier`, `LayaMLXClassifier`, `DEFAULT_MODEL`, `DEFAULT_MLX_MODEL` | `__import__(self._module)` → `await import(this._module)`, where `_module` = `'@shyftlabs/continuum-laya-onnx'` for TS (an optional, not-yet-existing package; see §4) and `'laya_mlx'` is unavailable in TS. `module.load(model, device=)` → `mod.load(model, {device})`. `asyncio.to_thread(agent.predict)` → `await agent.predict(state, wire)` (accept sync or async). `getattr(agent,'cfg',{}).get('max_len')` → `agent?.cfg?.max_len`. Injected `agent` option is kept: all unit tests use a `FakeLayaAgent`. | laya → onnxruntime-node (unverified); laya-mlx → dropped | M | Reported `model` is always the checkpoint id, overriding the `laya-rl-agent` body. Truncation: when `max_len` is an integer, `usage.input_tokens` is an integer and `rows > 0`, and `tokens >= max_len * rows`, set `usage.truncated = true` and log the warning `%s truncated the state to its %s-token context for every question; the decision was made on part of the input (checkpoint %s).` (no state). Errors: re-throw `SystemOneNotConfiguredError` unchanged; anything else becomes `SystemOneBackendError("The <name> model failed (<ErrName>).")` and never carries the message. Missing module message: `The <name> System One backend needs the '<module>' package: <install hint>.<install_note>`. MLX note: ` It installs only on Apple Silicon Macs (MLX); elsewhere use laya:.` Capabilities: all 3 kinds, structured state, egress local, calibrated true. |
| `evaluation/__init__.py` | 68 | Barrel with optional deepeval/ragas | `packages/evaluation/src/index.ts` (+ subpaths `./deepeval`, `./ragas`) | re-exports | `try: import …; __all__ += […]` → separate subpath entry points, so the package root never imports `deepeval`. `DeepEvalEvaluator` and `RagasEvaluator` are exported only from their subpaths (`@shyftlabs/continuum-evaluation/deepeval`, `@shyftlabs/continuum-evaluation/ragas`). Each one checks its peer dependency on first use through a dynamic import, which is the TS form of `_require_*` (see the deepeval row). | — | S | — |
| `evaluation/types.py` | 192 | EvalCase / CriterionScore / EvalResult / EvalStatus | `packages/evaluation/src/types.ts` | `EvalStatus`, `EvalCase` (`toDict`, `fromDict`), `CriterionScore` (`toDict`), `EvalResult` (`computeOverall`, `toDict`, `fromDict`) | dc → classes with a constructor taking a snake_case options object. `str, Enum` → const object + union. `datetime` field → `Date`; `to_dict` → `pyIsoformatUtc(created_at)`. `uuid4().hex[:12]` → `hex12()`. `isinstance(context, str)` coercion and `TypeError` → same in the constructor, with the message from `pyTypeName`. | — | S | JSON shapes: §3.7. `computeOverall(passThreshold = 0.7)` **overwrites every `passed`** by `score >= threshold`. Empty scores → overall null, passed false, status SKIPPED. `toDict` drops metadata keys starting with `_`. `fromDict` does **not** restore `created_at` (new timestamp) and uses `EvalStatus(data.status ?? 'skipped')`, throwing on an unknown value like Python's `ValueError`. |
| `evaluation/evaluator_agent.py` | 414 | LLM-as-judge agent | `packages/evaluation/src/evaluator-agent.ts` | `EvaluatorAgent` (`execute`, `evaluate`, `_judgeCriterion`, `toDict`), `_ParseError`, `_parseJsonResponse`, `createEvaluatorAgent`, `_DEFAULT_JUDGE_INSTRUCTIONS`, `_NO_MEMORY`, `_NO_SESSION` | `@dataclass` subclass of the `BaseAgent` dataclass → `class EvaluatorAgent extends BaseAgent`, using the agent group's TS BaseAgent constructor-options pattern, plus fields `criteria` (default `['correctness','helpfulness']`), `pass_threshold` 0.7, `judge_model` null, `judge_temperature` 0.0 (null omits it), `rubrics` {}. `__post_init__` → constructor tail: name required (`AgentConfigurationError("Agent name is required")`), force `memory_config = {search_memories:false, store_memories:false}`, `config = {log_to_session:false}`, default instructions. `object.__setattr__` → direct assignment. `time.monotonic` → `performance.now()`. | — | M | The prompt text and the parse/clamp rules are given verbatim in §3.8. `execute()`: `JSON.parse` failure (or a missing key, which cannot happen in Python because it uses `.get`) → treat the whole input as both case input and response. A non-object JSON such as `"[1]"` → Python `payload.get` raises `AttributeError`, which is NOT caught and propagates. In TS throw `TypeError` too, not the fallback. The response content is `json.dumps(result.to_dict())`, so use `pyJsonDumps` (ensure_ascii, Python separators). `run_artifacts={"eval_result": dict}`. Status SUCCESS unless the result status is ERROR, which `evaluate` never produces. `metadata._usage` is popped and becomes `AgentResponse.usage`. |
| `evaluation/langfuse_datasets.py` | 369 | Langfuse dataset & score management | `packages/evaluation/src/langfuse-datasets.ts` | `LangfuseDatasetClient` (`ensureDatasetExists`, `uploadCase`, `uploadBulkCases`, `linkRun`, `uploadScores`, `fetchCases`, `_client`) | Python methods are **sync** (Langfuse v2 Python SDK). The Langfuse JS SDK is async, so every method returns a Promise. `getattr(x,'id','')` → `x?.id ?? ''`. `next((i for …), None)` → `find`. `items[:limit]` → `slice(0, limit)`. The raw client lookup `getattr(client,'client',None) or getattr(client,'_client',None)` is kept against the TS observability wrapper. | langfuse → `langfuse` npm (via the observability wrapper) | M | Score name `<evaluator>/<criterion>`. The overall score is named `<evaluator>/overall` with comment `passed=True`/`passed=False` (**Python bool spelling**). `data_type "NUMERIC"`. `comment = reasoning \|\| null`. Item input `{input_text, context}`, metadata `{...case.metadata, ...extra, case_id}`. Fetch: dict input → `input_text = String(input.input_text ?? '')`, `context = [...(input.context ?? [])]`. A non-dict input → `String(input)`, context `[]`. `expected_output` → `String(x)` if not null. `metadata.langfuse_item_id = String(id ?? '')`. Errors in `link_run`/`fetch_cases` are caught and logged as warnings, and `fetch_cases` returns `[]`. `ensure_dataset_exists` and `upload_scores` do NOT catch. The wrapper call names in TS must be confirmed with the observability group: Python `get_dataset`, `create_dataset(name, description, metadata)`, `create_dataset_item(dataset_name, input, expected_output, metadata)`, `score(trace_id, observation_id, name, value, comment, data_type)`. For JS `item.link(...)`: `item.link({id: traceId}, runName, {description, metadata})`, plus `raw.fetchTrace(traceId)` in place of `get_trace`. |
| `evaluation/deepeval_eval.py` | 182 | deepeval-backed evaluator | `packages/evaluation/src/deepeval.ts` (subpath `@shyftlabs/continuum-evaluation/deepeval`) | `DeepEvalEvaluator`, `_requireDeepeval` | `@dataclass` + `__post_init__` import check → constructor `{metrics = [], name = 'deepeval-evaluator'}` plus `static async create()`, which does `await import('deepeval')` and throws `Error("deepeval is not installed.\nInstall it with:  npm install deepeval")`. The plain constructor does the same check lazily on the first `evaluate`. `loop.run_in_executor(None, deepeval.evaluate(...))` → for each metric `await metric.measure(testCase)` sequentially (the TS deepeval `evaluate()` prints and has a different config); read `metric.score`, `metric.success` (`isSuccessful()`), `metric.reason`, `metric.name`/`__name__`. | deepeval (py) → deepeval npm 0.9.x | M | `LLMTestCase{input, actualOutput, expectedOutput, retrievalContext: context.length ? context : undefined}`. Any throw → `EvalResult{status: ERROR, evaluator_name, case_id, agent_response, latency_ms, metadata:{error: String(e.message)}}` (all-or-nothing, like Python). The score for each configured metric, in configured order: `criterion = name` (Python: `getattr(metric,'name', type(metric).__name__)`), score `Number(score ?? 0)`, passed `!!success`, reasoning `String(reason ?? '')`, `metadata = {threshold}` only if the threshold is not null. Then `computeOverall()` **with the default 0.7** overwrites `passed`. Keep this. deepeval TS covers 47 of 49 metrics; any metric lacking `measure` → throw → ERROR result. |
| `evaluation/ragas_eval.py` | 253 | RAGAS-backed evaluator | `packages/evaluation/src/ragas.ts` (subpath `@shyftlabs/continuum-evaluation/ragas`) | `RagasEvaluator`, `_buildMetrics`, `_requireRagas`, `_ALL_METRIC_NAMES` | `warnings.catch_warnings` → none. `ragas.evaluate` + HF `Dataset` + langchain-openai → **reimplemented on deepeval TS metrics** (§4). `os.environ.get('OPENAI_API_KEY')` → `process.env.OPENAI_API_KEY` (deepeval reads it too). `math.isnan` → `Number.isNaN`. | ragas/datasets/langchain-openai → deepeval npm metrics | M | Mapping: `faithfulness → FaithfulnessMetric`, `answer_relevancy → AnswerRelevancyMetric`, `context_precision → ContextualPrecisionMetric`, `context_recall → ContextualRecallMetric`, all `{model:'gpt-4o-mini', threshold}`. **The criterion names stay the RAGAS names.** Defaults: `metric_names` = all four in that order, `name='ragas-evaluator'`, `pass_threshold=0.7`, `metric_thresholds={}`; `ragas_llm`/`ragas_embeddings` are accepted and ignored. Flow and error metadata strings: §3.7. Scores numerically differ from RAGAS (different prompts); this is documented in the README. |
| `evaluation/build_golden_dataset.py` | 667 | TaxPilot golden-dataset CLI (pgvector sample → GPT Q&A → RAG SSE → EvalCases → optional RAGAS/DeepEval) | `packages/evaluation/scripts/build-golden-dataset.ts` (not exported; runnable with `node --experimental-strip-types` or tsx), with the guard + constants also exported from `packages/evaluation/src/scripts-shared/source-types.ts` for tests | constants (`SAMPLE_TARGETS`, `ALLOWED_SOURCE_TYPES`, `MAX_DOC_CHARS` 8000, `MAX_CHUNK_CHARS` 2000, `MAX_CHUNKS_PER_DOC` 6, `RAG_TIMEOUT` 60, `RAG_DELAY_SECONDS` 1.5, `RANDOM_SEED` 42), `_requireKnownSourceType`, `_psql`, `getSourceRefs`, `getChunksForRefs`, `buildDocContext`, `generateQaFromDocument`, `callRagApi`, `_citationsToContext`, `saveCases`, `saveResults`, `printSummary`, `runRagas`, `runDeepeval`, `main`, `evalOnly`, argparse CLI | `os.environ.setdefault` at import → done at the top of the script **before** importing `@shyftlabs/continuum-*`. `subprocess.run([...docker exec psql --csv])` → `execFileSync('docker', [...], {timeout, encoding:'utf8'})` (no shell). `csv.DictReader` → a minimal RFC 4180 parser in `scripts-shared/csv.ts` (around 40 lines; no dependency). `random.Random(42).sample` and global `random.sample` → seeded `mulberry32(42)` sample (§4: not reproducible against Python). `OpenAI(...).chat.completions.create(response_format json_object, timeout=30)` → `openai` npm, same parameters. `httpx.AsyncClient.stream` + `aiter_lines` → `fetch` + `TextDecoderStream` line splitter. `argparse` → `node:util.parseArgs` (`--output`, `--run-eval`, `--eval-only CASES_JSON`). `Path(__file__).parent/'eval-dataset'` → `new URL('./eval-dataset/', import.meta.url)`. `collections.Counter` → Map counting. | httpx → fetch; openai → openai npm; subprocess → node:child_process | M | Project-specific (TaxPilot). Port it for completeness, but it is low priority (last WP). The SQL-injection guard is exact: `ValueError("Unknown source_type '<x>'; expected one of [<sorted repr>]")`, and the allowlist equals the `SAMPLE_TARGETS` keys. Single quotes in source_refs are doubled. The SQL text is kept verbatim. `print` lines are kept verbatim (console.log). Partial save every 20 cases to `golden_cases_partial.json`, deleted at the end. Outputs: `golden_cases.json`, `golden_ragas.json`, `golden_deepeval.json` (`JSON.stringify(x, null, 2)` ≈ Python `indent=2, ensure_ascii=False`, but Python puts `", "`-free newlines, so output matches except for empty containers: Python prints `[]` and `{}` inline, as does JS). |
| `evaluation/generate_eval_dataset.py` | 674 | TaxPilot multi-source template-question dataset CLI | `packages/evaluation/scripts/generate-eval-dataset.ts` (+ shared helpers in `src/scripts-shared/`) | constants (`CSV_DIR`, `DEFAULT_SAMPLES_PER_SOURCE` 5, `ALLOWED_SOURCE_TYPES`, `DB_URL`), the 4 template lists, `_pickTemplate`, `_cleanSectionLabel`, `loadIrcSections`, `loadChunksFromDb`, `makeQuestion`, `makeExpectedOutput`, `callRagApi`, `_citationsToContext`, `generateDataset`, `runRagas` (3 metrics, no context_recall), `runDeepeval`, `saveCases`, `saveResults`, `printSummary`, `main`, CLI | Same as above. `re.search(r"§\s*([\w\-]+)\s*[-–]\s*(.+)")` → the JS regex `/§\s*([\w-]+)\s*[-–]\s*(.+)/u`. Note that Python `\w` is Unicode-aware; use `[\p{L}\p{N}_-]` with the `u` flag. `str.format` templates → a `fmt(template, vars)` helper. `psql -t -A -F '\t'` output parse → split lines on the first tab. | same | M | `callRagApi`, `_citationsToContext`, `saveCases`, `saveResults` and `printSummary` are **duplicated** between the two scripts. In TS, put them once in `src/scripts-shared/rag.ts` and `report.ts` (identical behaviour). Template selection uses a seeded RNG per item (`Random(42 + i).choice`) → `mulberry32(42 + i)`. `DB_URL` is read but unused (docker exec only); keep it. Output files: `generated_cases.json`, `ragas_results.json`, `deepeval_results.json`. |

Files covered: 35 of 35.

---

## 3. Behaviour that must be preserved exactly

### 3.1 Temporal `AgentWorkflow`

**State.** The fields and their initial values:

- `_status = "running"`
- `_current_step_index = 0`
- `_step_results = []`
- `_approval_decisions = []`
- `_pending_approvals = []` (the reviewer-visible list)
- `_tool_approvals = {}` (request_id → entry)
- `_cancelled = false`
- `_pending_decision = null`
- `_injected_input = null`
- `_last_output = ""`
- `_unauthorized_attempts = []`
- `_total_steps`, set in `run` (the query defaults to 0 before that)

**`run(input: WorkflowInput)`.** The steps, in order:

1. Set `_last_output = input.initial_input` and `_total_steps = steps.length`.
2. **Validate every step before executing any of them.** On the first failure, set `_status="failed"` and return `WorkflowResult{status:"failed", content:null, step_results:[], error:"Step {i} validation failed: {e}"}`. `approval_decisions` takes its default `[]`. Any outer error returns `"Workflow step validation error: {e}"`.
   - The text of `{e}` for a pydantic error is a multi-line pydantic message. TS keeps the prefix exactly and uses a zod message for the remainder, so it is not byte-identical, and the tests check only the prefix.
   - For an unknown or missing type, `{e}` = `Unknown step type: <value>` (`None` for missing). This part is byte-identical.
3. For each step:
   - If `_cancelled`, return `{status:"cancelled", content:_last_output\|\|null, step_results, approval_decisions}` with `_status="cancelled"`.
   - Otherwise set `_current_step_index=idx`, parse, and dispatch. Agent, parallel, conditional and wait steps execute directly; for wait, `sleep(duration_seconds)`.
   - Approval: if not approved, `final = _status in ("timed_out","cancelled") ? _status : "rejected"`. Set `_status=final` and return `{status:final, content:_last_output\|\|null, step_results, approval_decisions}`.
   - **Quirk to keep:** a cancel during an approval wait returns False while `_status` is still `"waiting_for_approval"`, so the result is `"rejected"`, not `"cancelled"`.
4. End: `_status="completed"` → `{status:"completed", content:_last_output\|\|null, step_results, approval_decisions}`.
5. Any exception, except Temporal cancellation (rethrown in TS), gives `_status="failed"` → `{status:"failed", content:_last_output\|\|null, step_results, approval_decisions, error:String(e)}`.
   - Python `str(e)` of an `ActivityError` is the Temporal message. TS uses `e.message`.

**Agent step.**

- `input = step.input \|\| _last_output`.
- Params: `{agent_name, input, session_id: wf.session_id, user_id: wf.user_id, metadata: step.metadata}`. `tags` defaults to `[]`.
- Options:
  - start-to-close `step.timeout` s
  - retry `{maximumAttempts: step.retries, initialInterval: 1s, backoffCoefficient: 2.0, maximumInterval: 60s}`
  - heartbeat timeout 60 s
- Note: `retries=0` means **unlimited** in Temporal. Keep this; do not "fix" it.
- Validate the result through `AgentActivityResult.parse`, append it, and set `_last_output = result.content` only if it is truthy.

**Approval step.** In order:

1. `request_id = "approval-" + uuid4hex[:12]` (workflow-deterministic uuid).
2. The `approval_info` dict, in this **key order**: `request_id`, `workflow_id`, `step_index`, `description`, `context` (= `_last_output`), `approvers`, `timeout`. Append it to `_pending_approvals`.
3. Then try `send_notification_activity({type:"approval_required", payload: approval_info})` with start-to-close 30 s and the **default retry policy**: set no retry option. On a throw, log the warning `Notification activity failed for approval {request_id}: {e}. Workflow continues without notification.`.
4. Then `_status="waiting_for_approval"` and `_pending_decision=null`.
5. Loop:
   - `remaining = step.timeout - (now-start)/1000`.
   - If `remaining <= 0`, remove the entry from pending, set `_status="timed_out"` and return false.
   - Otherwise `await condition(() => _pending_decision !== null \|\| _cancelled, remaining*1000)`. On timeout, the same timed-out path.
   - If `_cancelled` → return false. The pending entry is **not** removed, and the status is left unchanged.
   - Take the candidate and clear `_pending_decision`.
   - If `candidate.request_id !== request_id` → log the warning `Approval decision request_id mismatch: expected '{rid}', got '{cid}'. Ignoring mismatched decision.` and continue.
   - If `!isAuthorized(step, candidate)` → log the warning ``Unauthorized approval attempt by '{by}' for request '{rid}': not in approvers {pyRepr(step.approvers)}. Ignoring.``, push `{request_id, decided_by, decision}` to `_unauthorized_attempts`, and continue.
   - Otherwise accept the decision.
6. Remove the entry from pending, push the decision to `_approval_decisions`, set `_status="running"`, and return `decision.decision === "approved"`.

Consequence to keep: an **escalated** decision is authorized but not "approved", so the workflow ends `rejected`.

**`isAuthorized(step, decision)`.** Returns true if `approvers` is empty, or the decision is `"escalated"`, or `decided_by ∈ approvers` (exact, case-sensitive string match).

**Parallel step.**

- Start all agents at once with per-agent options (timeout, retries from each `AgentStep`, heartbeat 60 s) and wait with `Promise.all`. One failure fails the step and goes to the outer handler, which returns `failed`.
- Append all results.
- Merge:
  - `first_success`: the first result whose `status !== "error"` → `_last_output = r.content`, even if `""`. If none succeed, `_last_output` is unchanged.
  - `structured`: an ordered object keyed by `r.agents_used[0]` or else `agent-{i}`. On collision, append `_1`, `_2`, … to the base key. Then `pyJsonDumps(parts)`: `{"a": "x", "a_1": "y"}` with ensure_ascii.
  - Anything else (default `concatenate`): `contents.filter(Boolean).join("\n\n")`.

**Conditional step.**

- Run the condition agent: input = `step.condition_input \|\| _last_output`, with `step.timeout`/`retries`/`metadata` and the same retry shape. Append its result.
- `is_true = content.strip().lower() in {"true","yes","1","approved","continue"}`. Python `str.strip()` strips Unicode whitespace; JS `trim()` is close enough.
- Execute the `if_true`/`if_false` list. Before each sub-step, return if cancelled. Agent, parallel, wait and nested conditional steps are supported.
- A branch approval uses `_current_step_index` as its step_index. If it is not approved → `_status = "rejected"` and **return from the conditional only**. The outer loop then continues, and its final status overwrites to `completed`. This is a known quirk; keep it for parity and put it on the bug list.

**Signal `submit_approval(decision?)`.**

- If the payload is not a valid `ApprovalDecision`, log a warning and return. Never throw from a signal handler. Validation uses zod `safeParse` on `request_id`, `decision` and `decided_by` (strings), `reason` (string or null, optional) and `decided_at` (string, optional, default now).
  - Warning text: `Ignoring a submit_approval signal carrying %s instead of an ApprovalDecision. The Data field was probably empty — send {"request_id": ..., "decision": "approved"|"rejected", "decided_by": ...}. Any pending approval is still answerable.`, where `%s` = `pyTypeName(payload)`: `NoneType` for null/undefined, `dict` for a partial object.
  - Difference: Python ignores a plain dict even when it is complete, because only the converter produces `ApprovalDecision` instances. TS accepts a complete object, because every TS payload is a plain object.
- If `_resolveToolApproval(d)` returns true, return. Otherwise set `_pending_decision = d`.

**`_resolveToolApproval`.**

- Look up the entry by request_id; none → false.
- If not authorized against `{description, approvers}`, log `Unauthorized tool-approval attempt by '%s' for request '%s': not one of the %d configured approvers. Discarded; the request stays pending.` and return true.
  - It names the actor, NEVER the roster: `test_log_canary` asserts the roster is absent.
  - It does NOT push to `_unauthorized_attempts`.
- Otherwise set the entry's `status`, `decided_by` and `reason`, push the decision to `_approval_decisions`, remove the entry from `_pending_approvals`, and return true.

**Signal `request_tool_approval(info)`.**

- `request_id = String(info.request_id \|\| "")`. If it is empty or already known → return (idempotent).
- Entry: `{request_id, workflow_id: currentWorkflowId() (or ""), description: String(info.description\|\|""), context: String(info.context\|\|""), approvers: [...(info.approvers\|\|[])], status:"pending", decided_by:null, reason:null}`.
- Push the reviewer view, which has these keys in this order: `request_id`, `workflow_id`, `description`, `context`, `approvers`. It has **no `step_index` and no `timeout`**.
- `data_labels` in the info is ignored.

**Signal `cancel_workflow()`.** Sets `_cancelled = true`.

**Signal `inject_input(data)`.** Sets `_injected_input = data`. Nothing reads it; keep it.

**Query `get_status`.** Returns `{status, current_step_index, total_steps, completed_steps: step_results.length, cancelled, unauthorized_attempts: copy}`.

**Query `get_approval_decision(request_id)`.** Returns:

- `{status:"unknown"}` if there is no entry;
- `{status:"pending"}` if pending;
- else `{status, decided_by, reason}`. The status can be `approved`, `rejected` or `escalated`.

**Query `get_pending_approvals`.** Returns a shallow copy of the list.

**Payload encoding.** Python uses `temporalio.contrib.pydantic.pydantic_data_converter`, whose payloads are `json/plain` with every field present (`None` → `null`). TS uses the default JSON converter. Every model is built through its zod schema with defaults, so all keys are present, with `null` and never `undefined`. Results must contain every `WorkflowResult` and `AgentActivityResult` field (`structured_output: null`, `usage: {}`, `error: null`, …). This lets a Python client start or read a TS-hosted workflow and vice versa, on the same task queue only if all workers are the same language.

### 3.2 System One layer (`classify`)

Order of operations:

1. Empty `questions` → `ValueError("classify() needs at least one question.")`.
2. `settings.system_one_disabled` (read live on every call) → `SystemOneDisabledError()`.
3. Resolve the classifier: the given classifier wins, else `resolveClassifier(spec)`.
4. Egress check:
   - `resolveActivePolicy(null, null, null)`. If the store or subject is null → skip.
   - `resource = "system_one:{egress}:{name}:{model}"`.
   - `subjects = labels.size ? [subject, ...sorted(labels)] : subject`. **A string, not an array, when there are no labels.**
   - `store.check(subjects, resource)`. Not allowed → `SystemOneAccessDeniedError(resource, policy_name, denial_message)`.
5. Plan (insertion order). Native kind → as-is. Score on a backend without score: if `choice` is supported → a choice with labels `{"0": level0, "1": level1, …}`; else if `binary` → binaries of that choice. Choice without choice support but with binary → binaries. Else → `SystemOneCapabilityError("Backend supports {pyRepr(sorted(kinds))}; a {kind} question ('{qid}') cannot be answered or derived from them.")`.
   - Each binary is keyed `"{qid}::{label}"` and has instructions exactly `{"question": <original instructions>, "candidate_answer": label, "candidate_description": description, "judge": "Is the candidate answer the correct answer to the question?"}`, with no criteria.
6. State: if `!caps.structured_state` and the state is not a string → `pyJsonDumps(state, {ensureAscii:false, default:String})`. Python separators give `{"a": 1}`, not `{"a":1}`, and this matters for NLI premises.
7. Batches:
   - If `max_questions` is null or 0, or the total ≤ max → a single batch.
   - Else ordered chunks of `max_questions`.
   - Calls are **sequential**. Merge distributions and raw confidence (later batches overwrite).
   - `_mergeUsage`: a boolean value → `Boolean(total[k]) \|\| v`. A number (non-boolean) where the existing value is a number or absent → sum. Otherwise overwrite.
   - `model = raw.model \|\| model`.
8. Answers, for each original question:
   - `filled = kind ∉ caps.question_types`.
   - `confidence = filled ? null : (raw_confidence[qid] ?? null)`.
   - Binary: `_normalise(qid, dist, {"true","false"})` → `BinaryAnswer{probability: dist.true, confidence}`. `filled_in` is always false, because a binary is never derived.
   - Choice: a native distribution, or derived (the normalised `P(true)` per label from `qid::label`, then normalised across labels). The label is the first max. Returns `ChoiceAnswer{label, probabilities, confidence, filled_in}`.
   - Score: native → `_normalise(qid, pyInt keys, {0..n-1})`. Else via the choice distribution with `int(label)`. `expected = Σ level·p`. Returns `ScoreAnswer`.
9. `Provenance{backend: classifier.name, model: model \|\| classifier.model, latency_ms, usage}`.

`_normalise` rules and messages (exact):

- The key set must equal the expected set → `The answer for '{qid}' has outcomes {pyRepr(sorted(map(str,dist)))}, expected {pyRepr(sorted(map(str,expected)))}.`
  - Expected-set comparison: for score, compare the `pyInt` keys to numbers; for others compare strings.
- Every value must be a number (booleans count), finite and ≥0 → `The answer for '{qid}' has an invalid probability.`
- With 2 outcomes, any value >1 → `The answer for '{qid}' has a probability above 1.`
  - This also applies to a 2-label choice or a 2-level score. Keep it.
- A sum ≤0 → `The answer for '{qid}' is all zeros.`
- Output: `v/total` per key, in the dist's key order.
- A missing qid → `The backend returned no answer for '{qid}'.`
- Non-integer score keys → `Score levels for '{qid}' are not integers.`

Exported helpers:

- `egressResource(c)` returns the string above.
- `systemOneDisabled()` returns `Boolean(settings.system_one_disabled)`.

`SystemOneContract` assertion messages:

- `a backend must support at least one question kind`
- `answered {sorted} , asked {sorted}`, exactly `answered ['a'], asked ['a', 'b']` (no space before the comma)
- `'{qid}' has outcomes [...]`
- `'{qid}': {repr}`
- `'{qid}' has probability {p}`
- `'{qid}' sums to {s}`
- `backend declares {sorted(kinds)} but answered a {kind} question`
- `backend raised {Name}, not a SystemOneError subclass`
- `the failing backend did not raise`
- `p95 {x:.1f} ms exceeds the {budget} ms budget`

`REFERENCE_STATE` is exactly `"The deploy failed twice and customers are seeing 500 errors. Can someone look now?"`. The reference questions:

- `urgent`: binary, "Does this message need attention right now?"
- `team`: choice, "Which team should handle this message?", labels:
  - `billing`: "Payments, invoices, subscriptions."
  - `technical`: "Outages, bugs, errors."
  - `none`: "No listed team fits."
- `severity`: score, "How severe is the reported problem?", levels: ["Cosmetic.", "Degraded but usable.", "Customers are blocked."]

Local NLI maths:

- Binary hypothesis = `true_criteria` if it is a non-blank string, else `_text(instructions)`.
- Choice hypotheses = the label description if it is a non-blank string, else the label.
- The premise is `_text(state)` (`pyJsonDumps(ensureAscii:false)` for non-strings).
- All pairs go in **one** predict call.
- Binary: `p = e/(e+c)`, or 0.5 if the sum is 0. Choice: the entailment per label normalised, or uniform `1/n` if the sum is 0.
- Label index from `id2label`: check `encoder.config` then `encoder.model.config`, lower-cased names.
- If `entailment` or `contradiction` is missing → `SystemOneNotConfiguredError("Model '<m>' does not label its outputs 'entailment'/'contradiction'; the local System One backend needs an NLI cross-encoder.", config_key system_one_backend)`. Python `{model!r}` gives single quotes.
- Predict errors → `SystemOneBackendError("The local NLI model failed (<ErrName>).", backend "local")`.
- A score question passed directly → `SystemOneCapabilityError("The local NLI backend cannot answer a score question ('<qid>').")`.
- The model loads once, lazily, never in the constructor. The raw result has `model = this.model`, no raw confidence and no usage.
- Capabilities: binary and choice only, `structured_state=false`, egress local, not calibrated.

### 3.3 System One registry

- Spec: `prefix:model`, split on the first `:`. Prefix and model are whitespace-trimmed.
- A missing separator, blank prefix or blank model → `SystemOneNotConfiguredError("System One backend spec {pyRepr(spec)} must look like '<backend>:<model>', e.g. 'jev:jev-latest' or 'local:cross-encoder/nli-deberta-v3-small'.", config_key "system_one_backend")`.
- Lookup order:
  1. runtime-registered factories
  2. builtins: `jev`→JevClassifier, `local`→LocalNLIClassifier, `openrouter`→JevOpenRouterClassifier, `laya`→LayaClassifier, `laya-mlx`→LayaMLXClassifier, each called as `new Cls({model})`
  3. plugins (the TS replacement for entry points; cached into the factories on first load)
  4. otherwise → `Unknown System One backend '{prefix}'. Built in: ['jev', 'laya', 'laya-mlx', 'local', 'openrouter']; others register through the 'continuum.system_one' entry-point group.`. For prefix `llm` it appends ` A general-purpose LLM is not a System One backend; leave the seam's switch off to use the LLM.`.
- **Keep the literal `'continuum.system_one' entry-point group` text** (`ENTRY_POINT_GROUP = "continuum.system_one"`). The TS docs explain the plugin mechanism.
- `resolveClassifier`, with nothing configured: `No System One backend is configured. Set SYSTEM_ONE_BACKEND (e.g. 'jev:jev-latest'), call container.set_system_one_classifier(...), or give the seam its own backend spec.`
- `requireBackend`, with nothing configured: `{seam} is set to use the System One classifier, but no backend is configured. Set SYSTEM_ONE_BACKEND (e.g. 'jev:jev-latest'), call container.set_system_one_classifier(...) before building the agent, or give the seam its own backend spec.`
  - Order of checks: an explicit spec (parsed only), then `settings.system_one_backend` truthy, then `container.has_system_one_classifier()`.
  - Keep the Python method names `set_system_one_classifier` inside the messages, or use the TS method name that core chooses consistently. Tests match on `SYSTEM_ONE_BACKEND`.
- Instances are cached per full spec string, and the same spec returns the same instance.

### 3.4 Jev / OpenRouter HTTP contract

**Endpoints.**

- Jev: `POST {TYPESAFE_BASE_URL.rstrip('/')}/v1/systemone`, default base `https://api.typesafe.ai`.
- OpenRouter: `POST {OPENROUTER_BASE_URL.rstrip('/')}/alpha/decisions`, default base `https://openrouter.ai/api`, so the URL is `https://openrouter.ai/api/alpha/decisions`.

**Headers.** Exactly `Authorization: Bearer <key.trim()>`, `Content-Type: application/json` and `User-Agent: continuum/<version>`.

**Body.** `{"model": <model>, "state": <state as-is>, "questions": {qid: wire}}`. The default model is `jev-latest` (Jev) or `typesafe/jev-1.13` (OpenRouter).

**Keys.**

- Each class reads only its own key: `api_key` option, else `settings.typesafe_api_key` / `settings.openrouter_api_key`.
- A blank or missing key → `SystemOneNotConfiguredError("The {name} backend needs an API key: set {TYPESAFE_API_KEY\|OPENROUTER_API_KEY} or pass api_key.", config_key = setting name)`.
- `timeout = Number(timeout \|\| settings.system_one_timeout_seconds)`, default 10.0.

**Retry and timing.**

- `deadline = now + timeout`. Two attempts at most.
- Per-attempt timeout = `max(0.1, deadline - now)`.
- Timeout → `SystemOneTimeoutError("Jev did not answer within {pyFloatStr(timeout)}s.", backend=name)`, **not retried**.
- Connection error:
  - On attempt 1, if `_canWait(backoff, deadline)` (`delay + 0.1 < deadline - now`), sleep `retry_backoff_s` (0.25) and retry.
  - Else → `SystemOneBackendError("Could not reach Jev ({ErrName}).")`.
- 2xx → parse JSON. Invalid → `SystemOneResponseError("Jev returned a body that is not JSON.")`.
- Non-2xx:
  - Compute `retry_after`. If the status is in `{408, 429, 500, 502, 503, 504, 524, 529}` and this is attempt 1, then `delay = retry_after ?? backoff`, and if it can wait, sleep and retry.
  - Otherwise → `SystemOneBackendError("{vendor} returned HTTP {status}{ (request_id=<x-typesafe-request-id>) if present}{ hint}.", backend, status, retry_after)`.
  - Hints: 401 → ` (the API key was not accepted)`, 402 → ` (insufficient credits on the account)`.
  - **The response body is never included anywhere.**

**`retry_after` parsing.**

- `retry-after-ms` header: if it is a finite float ≥0 → ms/1000.
- Otherwise `retry-after`:
  - a finite float ≥0 → seconds;
  - else an HTTP date → `max(0, date - now)`;
  - else null.
- Guard: Python `float("")` raises, so an empty string → move on to the date parse, which fails → null.

**Approval-adapter deferral reasons (verbatim).**

- Outside an activity: `This run is not inside a Temporal activity, so no reviewer could be reached. Use an in-process approval handler here.`
  - Log: `temporal_tool_approval is configured but this run is not inside a Temporal activity, so no workflow can be asked — deferring '%s'`
- Handle fetch failure: `The approval workflow could not be reached ({e}). If this says 'Not connected', the GLOBAL Temporal client needs connecting — a worker's own client is a different one: await get_temporal_client().connect(host).`
  - In TS keep the text, but say `await getTemporalClient().connect(host)`. The test asserts `connect` and `GLOBAL` are mentioned.
- Signal failure: `The approval workflow could not be reached ({e}).`
- Query failure: `Lost contact with the approval workflow ({e}).`
- Unknown: `The approval request did not reach a reviewer.`
- Reject default: `A reviewer declined this action.`
- Builder with a null handle: `temporal_approval_handler needs a workflow handle to signal. Pass client.get_workflow_handle(workflow_id) for the workflow running this agent.`

### 3.5 Typed-decision wire format (Jev, OpenRouter, Laya)

| Continuum | Wire out | Answer in |
|---|---|---|
| Binary | `{"type":"noul","instructions":X}` + `"criteria":{"true":T,"false":F}` only if T or F is not null | `{"type":"noul","noul":p,"confidence"?:c}` → `{"true":p,"false":1-p}` |
| Choice | `{"type":"choice","instructions":X,"criteria":{label: description,…}}` | `{"type":"choice","probabilities":{label:p},"confidence"?}` → keys `String(k)` |
| Score | `{"type":"score","instructions":X,"criteria":[level0, level1,…]}` | `{"type":"score","probabilities":{"0":p,…}}` → keys `pyInt(k)` |

The body must be an object with an object `answers`. Otherwise → `SystemOneResponseError("{vendor}'s response has no answers object.")`.

Each answer:

- A missing answer or the wrong `type` → `"{vendor} returned no {wiretype} answer for '{qid}'."`.
- A malformed answer → `"{vendor}'s answer for '{qid}' is malformed."`.

`usage` is the body's `usage` object without null values, or `{}`. `model = String(body.model \|\| fallback)`.

### 3.6 Error codes and messages (Temporal)

| Class | code | default message | category / severity |
|---|---|---|---|
| TemporalError | TEMPORAL_ERROR | Temporal integration error | INTERNAL / HIGH |
| TemporalConnectionError | TEMPORAL_CONNECTION_ERROR | Failed to connect to Temporal server | NETWORK / HIGH |
| TemporalWorkflowError | TEMPORAL_WORKFLOW_ERROR | Temporal workflow error | INTERNAL / HIGH |
| TemporalActivityError | TEMPORAL_ACTIVITY_ERROR | Temporal activity error | INTERNAL / HIGH |
| AgentNotRegisteredError | AGENT_NOT_REGISTERED | Agent not registered in the Temporal agent registry | CONFIGURATION / HIGH |
| ApprovalTimeoutError | APPROVAL_TIMEOUT | Approval request timed out | INTERNAL / MEDIUM |
| WorkflowCancelledError | WORKFLOW_CANCELLED | Workflow was cancelled | INTERNAL / MEDIUM |

`ImportError` text for a missing extra (Python): `temporalio is required for Temporal support. Install it with: pip install -e '.[temporal]'`. TS gets the natural module-not-found error from the peer dependency. Optionally wrap the root import in a helpful error: `@temporalio/* is required for Temporal support. Install: npm i @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity`.

### 3.7 Evaluation data shapes (shared with Python files and Langfuse)

`EvalCase.to_dict` (key order): `{case_id, input_text, expected_output, context, metadata}`.

- `from_dict` defaults: `input_text ""`, `expected_output null`, `context []`, `metadata {}`, `case_id` new.
- `case_id = "case_" + hex12`.
- `context` given as a string → `[str]`. Any other non-list → `TypeError("EvalCase.context must be a list of strings, got <pytype>")`.

`CriterionScore.to_dict`: `{criterion, score, passed, reasoning, metadata}`.

`EvalResult.to_dict`: `{case_id, evaluator_name, overall_score, overall_passed, status, scores:[…], agent_response, latency_ms, langfuse_trace_id, created_at: pyIsoformatUtc, metadata: without "_" keys}`.

- Defaults: `scores []`, `overall_score null`, `overall_passed false`, `status "skipped"`, `evaluator_name ""`, `case_id ""`, `agent_response ""`, `latency_ms 0`, `langfuse_trace_id null`, `created_at now`, `metadata {}`.
- `latency_ms` is an int: `Math.trunc(ms)`, matching Python `int()`.
- `overall_score` is the arithmetic mean. Python writes whole-number floats as `1.0`, while JS writes `1`. **Decision: accept this one difference.** JSON consumers treat the two equally, and JS cannot tell a float 1.0 from an int 1. Use `pyJsonDumps` (separators and ensure_ascii) for the `execute()` content and the workflow outputs. Result files use `JSON.stringify(x, null, 2)`.

`EvalStatus` values: `passed`, `failed`, `skipped`, `error`.

`RagasEvaluator.evaluate` flow:

1. Warn when the context is empty: `RagasEvaluator: EvalCase.context is empty — RAGAS metrics will be unreliable without retrieved documents.`
2. If there is no `OPENAI_API_KEY` → `EvalResult{status:error, evaluator_name, case_id, agent_response, metadata:{error:"OPENAI_API_KEY not set"}}` (latency 0).
3. Build the metrics. Unknown names give the warning `RagasEvaluator: unknown metric '%s', skipping`. None left → error `"No valid metrics to evaluate"`.
4. Run them. On a throw → error result with latency and `metadata.error = String(e.message)`.
5. Scores: NaN or null → 0. `threshold = metric_thresholds[name] ?? pass_threshold`, `passed = score >= threshold`, `metadata {ragas_metric: name, threshold}`.
6. `computeOverall(pass_threshold)` overwrites `passed`.

Langfuse score names: `{evaluator_name}/{criterion}` and `{evaluator_name}/overall`, with comment `passed=True`/`passed=False` and data type `NUMERIC`.

### 3.8 EvaluatorAgent prompts (verbatim)

Default system instructions (exact text, including the en dashes and newlines):

```
You are an objective, impartial evaluator. For the given criterion you will receive the user input, the agent response, and optionally the expected output and retrieved context.

Respond ONLY with valid JSON in exactly this format:
{"score": <float 0.0–1.0>, "passed": <true|false>, "reasoning": "<one sentence>"}

Scoring guide:
  1.0 — fully correct, complete, and satisfies the criterion
  0.7 – 0.9 — mostly correct, minor issues
  0.4 – 0.6 — partially correct, notable gaps
  0.0 – 0.3 — incorrect or fails the criterion
Do not include any text outside the JSON object.
```

**User message.** The following parts, joined with `"\n\n"`:

- `Criterion: {c}`
- `Rubric: {rubric}` (default `Evaluate whether the response satisfies the criterion: '{c}'.`)
- `User input:\n{input}`
- `Agent response:\n{resp}`
- optionally `Expected output:\n{exp}` (if truthy)
- optionally `Retrieved context:\n` + context joined by `"\n---\n"` (if non-empty)

**LLM call.** `messages=[{role:system, content:instructions}, {role:user, …}]`, `LLMConfig{model: judge_model \|\| settings.default_llm_model, temperature: judge_temperature, max_tokens: 300}`, `auto_session=false`.

- Usage comes from `llm_response.usage`, with `?? 0` on each count.
- Criteria are judged **sequentially**, in order.

**Parsing (`_parseJsonResponse`).**

- Trim; try `JSON.parse`. If the result is a plain object (not an array) → return it.
- Else take the substring from the first `{` to the last `}` (only if the last is after the first) and try again.
- Else throw `_ParseError("Could not extract valid JSON from LLM response (length={len}). Preview: {text[:200]}")`.
- `len` counts code points (Python `len`); the preview is the first 200 code points.

**Parse failure.** `CriterionScore{score 0, passed false, reasoning "JSON parse error: {msg}", metadata {error:"json_parse_failure", raw_response: content[:500]}}`, with usage kept.

**Score.**

- `score = clamp(pyFloat(raw.score ?? 0.0), 0, 1)`.
- `passed = Boolean(raw.passed ?? score >= threshold)`. Note: Python `bool("false")` is true. Keep the JS truthiness equivalent: `Boolean("false") === true`. It is overwritten later anyway.
- `reasoning = String(raw.reasoning ?? "")`. Python `str(None)` is "None", but `.get` with a default only applies when the key is missing. An explicit null becomes `"None"`, so emulate it as `raw.reasoning === null ? "None" : String(raw.reasoning ?? "")`.

**Any other exception** (including `pyFloat` failure) → `CriterionScore{score 0, passed false, reasoning "Evaluation error: {e}", metadata {error: String(e)}}`, with usage zero.

**`evaluate`.** Builds `EvalResult{scores, evaluator_name, case_id, agent_response, latency_ms, status: PASSED, metadata: {_usage}}`, then `computeOverall(pass_threshold)`.

**`toDict`.** `{...super.toDict(), criteria, pass_threshold, judge_model, judge_temperature, rubrics, workflow_type: "evaluator"}`.

### 3.9 Env vars / config keys (must exist in the TS zod env schema, owned by the core config group)

| Area | Variables |
|---|---|
| System One | `SYSTEM_ONE_BACKEND` (null), `SYSTEM_ONE_DISABLED` (false), `SYSTEM_ONE_TIMEOUT_SECONDS` (10.0), `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL` (`https://api.typesafe.ai`), `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL` (`https://openrouter.ai/api`). New TS-only: `CONTINUUM_SYSTEM_ONE_PLUGINS`. |
| Temporal | `TEMPORAL_ENABLED` (false), `TEMPORAL_HOST` (`localhost:7233`), `TEMPORAL_NAMESPACE` (`default`), `TEMPORAL_TLS` (false), `TEMPORAL_API_KEY`, `TEMPORAL_TASK_QUEUE` (`orchestrator-agents`), `TEMPORAL_ENABLE_HUMAN_IN_LOOP` (true), `TEMPORAL_APPROVAL_TIMEOUT_SECONDS` (86400), `TEMPORAL_WORKFLOW_EXECUTION_TIMEOUT` (604800), `TEMPORAL_ACTIVITY_START_TO_CLOSE_TIMEOUT` (300), `TEMPORAL_ACTIVITY_RETRY_MAX_ATTEMPTS` (3) |
| Evaluation | `DEFAULT_LLM_MODEL` (settings.default_llm_model), `OPENAI_API_KEY` (read directly from the environment by ragas and the scripts) |
| Scripts | `TAXPILOT_API_URL` (`http://localhost:8000`), `TAXPILOT_API_TOKEN`, `DATABASE_URL` (`postgresql://taxpilot:taxpilot_dev@localhost:5432/taxpilot`). They set the defaults `SESSION_ENABLED=false` and `MEMORY_ENABLED=false`. |
| Test-only live flags | `SYSTEM_ONE_LIVE_LOCAL`, `SYSTEM_ONE_LIVE_LOCAL_MODEL`, `SYSTEM_ONE_LIVE_LAYA`, `SYSTEM_ONE_LIVE_LAYA_MLX` |

The settings object must be **mutable and read per call** (`systemOneDisabled()`, `requireBackend`, the Jev key lookup), so tests can override it with `vi.spyOn`/direct assignment, as monkeypatch does now.

---

## 4. Things that cannot be ported 1:1, and the decided approach

1. **Temporal workflow sandbox.**
   - Python uses `sandboxed=False` classes. TS workflows run in a V8 isolate bundled with webpack from `workflowsPath`. They cannot import Node built-ins, `@shyftlabs/continuum-core` logging, or the registry.
   - **Decision:** workflow files import only `@temporalio/workflow`, a zod-only `types/models.ts`, `workflows/defs.ts` and a pure `pycompat` subset. Logging uses the workflow `log`.
   - Handler logic lives in pure `*State` classes, unit-tested directly. This replaces `AgentWorkflow.__new__` in `test_tool_approval_workflow.py`.
   - Workflow-type names equal the Python class names (exported function names), so a Python client can start TS-hosted workflows.
2. **Non-deterministic `uuid.uuid4()`** in the Sequential and Loop workflows (a Python replay hazard). **Decision:** use the deterministic workflow `uuid4()`. The ID format is unchanged.
3. **`wait_condition` raising `TimeoutError`.** TS `condition(fn, ms)` returns false instead. The logic is mapped as is.
4. **Cancellation.**
   - Python's broad `except Exception` does not catch `CancelledError`. TS `catch` catches everything.
   - **Decision:** in every workflow `catch`, `if (isCancellation(err)) throw err;`.
   - In activities, `Context.current().cancellationSignal` aborts the runner.
   - In the approval adapter, an `AbortSignal` replaces asyncio task cancellation. This requires the agent group to pass `{signal}` to approval handlers and to abort it when `approval_timeout` fires.
5. **Worker registration of custom workflows by class.** It is impossible in TS. **Decision:** `registerWorkflowsModule(path)`; the manager generates an aggregate entry file. `registerActivity(name, fn)`.
6. **Worker connection.** The TS worker needs a `NativeConnection` (from the Rust core), separate from the client `Connection`. **Decision:** the connectors group's `TemporalConnector` exposes `connect()` (Client) and `connectNative()` (NativeConnection), both honouring TLS and the API key. The Temporal worker is **Node-only**; there is no Bun/Deno worker.
7. **pydantic data converter vs the TS JSON converter.** Both use `json/plain`. Python pydantic converts snake_case fields and dumps `None` as `null`. **Decision:** TS keeps snake_case fields and always materialises defaults through zod, so no keys are missing. `datetime` fields are ISO strings already (typed as `str` in the models), so there is no conversion. Mixed-language **workers on one task queue are not supported** (sticky workflow caches and code differ). Mixed-language **clients and workers** are supported.
8. **Python `repr` / `json.dumps` formatting embedded in outputs.** This covers:
   - the Parallel workflow `str(parts)`;
   - the AgentWorkflow `json.dumps(parts)`;
   - the approval-adapter args `json.dumps(sort_keys)`;
   - error messages that list Python lists;
   - the `passed=True` comment;
   - the Jev timeout `10.0s`;
   - ISO timestamps with `+00:00` and microseconds.

   **Decision:** a shared pure `pycompat` module with golden tests generated from Python (WP1 creates the fixture JSON by running a short Python script in CI once and committing the output).
9. **Multiple inheritance of exceptions.** **Decision:** single `extends` of the first concrete base, plus brand symbols with `Symbol.hasInstance` on `SystemOneError`, and core's policy-denied marker.
10. **Entry-point plugins (`importlib.metadata.entry_points`).** **Decision:** `loadSystemOnePlugins()` (async). It reads `CONTINUUM_SYSTEM_ONE_PLUGINS` and `package.json#continuum.systemOne` maps, `import()`s each module, and calls `registerBackend(prefix, factory)`. It runs automatically in core lifecycle init and can be called manually. `createClassifier` stays sync.
11. **sentence-transformers CrossEncoder.** **Decision:** transformers.js sequence-classification with tokenizer text pairs plus softmax.
    - The default HF id is aliased to an ONNX mirror (`Xenova/nli-deberta-v3-small`), while the reported model name stays unchanged.
    - Ids without ONNX weights → `SystemOneNotConfiguredError`.
    - No `asyncio.to_thread`; inference is already async.
12. **Laya (Python package `laya`).** No JS package exists.
    - **Decision:** keep `LayaClassifier` with the injectable `agent` (`predict(state, wire)`, `cfg.max_len`). The default `_load()` dynamically imports `'@shyftlabs/continuum-laya-onnx'`, which does not exist yet. On failure it throws `SystemOneNotConfiguredError("The laya System One backend needs the '@shyftlabs/continuum-laya-onnx' package: npm install @shyftlabs/continuum-laya-onnx (ONNX port of convaiinnovations/laya; not yet published — inject an agent or run Laya behind a typed-decision HTTP endpoint and use a custom backend).")`.
    - A follow-up spike (WP3-spike, not blocking) evaluates exporting the checkpoint to ONNX for onnxruntime-node.
13. **Laya-MLX.** Dropped as a runtime.
    - **Decision:** `LayaMLXClassifier` still exists (same class shape, `name='laya-mlx'`, default `aac6fef/laya-mlx`), so the registry prefix, `create_classifier('laya-mlx:x')` and the contract tests with an injected agent behave identically.
    - `_load()` always throws NotConfigured with the install note ` It installs only on Apple Silicon Macs (MLX); elsewhere use laya:.` plus ` (not available in the TypeScript port)`.
14. **`asyncio.to_thread` / `run_in_executor`** for laya, deepeval and ragas. TS libraries are async-native, so there are no threads. The test `test_prediction_runs_off_the_event_loop` (Laya) is reinterpreted as "the prediction is awaited and does not block": assert that a concurrently scheduled timer fires while a fake agent's async predict is pending.
15. **`threading.Lock` everywhere** (registries, lazy model loads). The JS event loop is single-threaded. **Decision:** no locks; lazy loads use a memoised promise. `test_concurrent_register_and_get` becomes a `Promise.all` interleaving test.
16. **RAGAS.** No JS port. **Decision:** reimplement on the deepeval TS metrics (§2 mapping).
    - The criterion names, flow, thresholds and error strings are preserved.
    - The numeric scores will differ from Python RAGAS; this is documented.
    - `ragas_llm`/`ragas_embeddings` are still accepted and ignored. The LLM is gpt-4o-mini; deepeval needs no embeddings.
17. **deepeval TS (beta 0.9.x, 47/49 metrics, no Synthesizer).** **Decision:** call `metric.measure(testCase)` per metric instead of the bulk `evaluate()`. Unsupported metrics fail into an ERROR result, as Python failures do.
18. **Langfuse sync (Python v2) vs async (JS).** All `LangfuseDatasetClient` methods become `async`. The behaviour is otherwise identical.
19. **Python `random.Random(42)` sampling in the dataset scripts.** **Decision:** not reproduced. The TS scripts use the seeded `mulberry32`, so they are deterministic across TS runs but give different samples from Python. A non-goal: the scripts are project-specific dev tools.
20. **pytest mixin contract suite.** It becomes `defineSystemOneContract()`, with the same test names, plus exported check functions (§2).
21. **Source-text tests via `inspect.getsource`.** They become `fs.readFileSync` of the `.ts` source with the TS identifier spellings fixed in §2. The workflow code must keep those identifiers.
22. **Known Python quirks deliberately preserved for parity** (each gets a `// parity:` comment and an entry in `docs/port/known-quirks.md`; fixing them is a separate, versioned decision):
    - (a) A cancel during an AgentWorkflow approval yields `rejected`.
    - (b) A branch approval rejection inside a conditional does not stop the workflow.
    - (c) An escalated decision ends a planned approval as rejected.
    - (d) An escalated tool approval makes the adapter poll until `approval_timeout`.
    - (e) The Sequential and Loop `submit_approval` have no request-id or allow-list check.
    - (f) `computeOverall` overwrites per-metric `passed` (deepeval success, ragas per-metric thresholds, the LLM `passed`).
    - (g) Jev messages say "Jev" for OpenRouter on timeout, connection error and non-JSON.
    - (h) The Parallel workflow `structured` uses a Python dict repr and drops duplicates.
    - (i) The notification activity uses the default (unbounded) retry policy.
    - (j) `retries=0` means unlimited attempts.
23. **Root optional imports.** ESM has no conditional re-export. **Decision:**
    - The `continuum` umbrella index exports everything except the Temporal runtime names.
    - The pure Temporal names (`AgentStep`, `ApprovalStep`, `ParallelStep`, `WorkflowInput`, `WorkflowResult`, `ApprovalRequest`, `ApprovalDecision`, `TemporalConfig`, `AgentRegistry`, `getAgentRegistry`) come from `@shyftlabs/continuum-temporal/types`, which is a regular dependency of the umbrella (zod only).
    - The runtime names come from `continuum/temporal`, which needs the `@temporalio/*` peers.
    - The MCP tools are always exported, because `@modelcontextprotocol/sdk` is a regular dependency of `@shyftlabs/continuum-tools`.
24. **`__version__`.** It comes from a build-time generated `version.ts` (written from package.json by a prebuild script). The test `test_version` becomes "`__version__` equals `package.json` version and is not `0.0.0+unknown`".

---

## 5. Tests

Counts are the `def test_` functions in each file. "+N contract" means tests inherited from `SystemOneContract`, which has 7 per subclass.

### 5.1 Tests that primarily cover this group

| Test file | Tests | Covers | Fixtures / fakes | Vitest equivalent |
|---|---|---|---|---|
| `tests/unit/system_one/conftest.py` | 0 (fixtures) | — | `FakeClassifier` (scripted backend: kinds, structured_state, egress, max_questions, model, answer fn, raw_confidence, usage, `.calls`); fixture `fake_classifier_cls`; autouse `_clean_system_one_state` (monkeypatch `settings.system_one_backend=None`, `system_one_disabled=False`, `reset_container()`, `clear_classifier_cache()` before and after) | `packages/system-one/test/helpers/fake-classifier.ts` + a vitest `setupFiles` entry with `beforeEach`/`afterEach` doing the same resets through settings assignment and `vi.restoreAllMocks()` |
| `tests/unit/system_one/test_layer.py` | 38 | types validation, answers, confidence pass-through, refusal of bad distributions, filling in kinds, state/batching, provenance, kill switch, egress check (policy store fixture), typed accessors, usage flags | FakeClassifier, monkeypatch settings, a policy store set through `continuum.security` policy context | `layer.test.ts`; policy context through the security package's ALS `runWithPolicy(...)` helper |
| `tests/unit/system_one/test_registry.py` | 15 | prefix registry, unknown/malformed spec, no `llm:`, instance caching, entry-point plugins (monkeypatch `entry_points`), container/settings/seam resolution, `require_backend` | `container` fixture (root conftest), monkeypatch entry_points | `registry.test.ts`; plugins via `CONTINUUM_SYSTEM_ONE_PLUGINS` pointing at a fixture module plus `vi.stubEnv` |
| `tests/unit/system_one/test_contract_suite.py` | 4 (+7 contract) | the suite passes a good fake and catches a broken backend (dropped answers, raw exceptions, over latency, undeclared kind) | FakeClassifier subclasses, `asyncio.sleep` | `contract-suite.test.ts`: `defineSystemOneContract({makeClassifier: () => new FakeClassifier()})`, plus direct calls of the exported check fns with `expect(...).rejects` |
| `tests/unit/system_one/test_jev_backend.py` | 21 (+7) | request shape, translation, criteria omission, response parsing, confidence, model/usage, error mapping, retries, Retry-After, timeout, connection failure, no body in errors, key config, repr, registry | `httpx.MockTransport` + `Recorder`, monkeypatch settings | `jev.test.ts`: inject `fetch: vi.fn(async (url, init) => new Response(...))` (simplest; no msw needed). Timeout through a fetch that rejects with `DOMException('…','TimeoutError')`; connection error through `TypeError('fetch failed')`. Set `retry_backoff_s = 0` on the instance. |
| `tests/unit/system_one/test_jev_openrouter_backend.py` | 19 (+7) | endpoint/key/default model, same format, criteria behaviour, dated snapshot model, `usage.cost`, 402/524/401, key isolation, egress resource | same | `jev-openrouter.test.ts`, same approach |
| `tests/unit/system_one/test_local_nli_backend.py` | 14 (+7) | hypotheses, single batch, probability maths, label order from config, errors, missing dependency message, load once, lazy construction, capabilities, registry | `FakeCrossEncoder` (predict + config.id2label); monkeypatch `builtins.__import__` to hide sentence_transformers; monkeypatch `_load` | `local-nli.test.ts`: inject `crossEncoder` fake. Missing dependency: `vi.doMock('@huggingface/transformers', () => { throw new Error('Cannot find module') })` before a dynamic import of the backend module. Load-once through `vi.spyOn(LocalNLIClassifier.prototype, '_load')`. |
| `tests/unit/system_one/test_laya_backend.py` | 18 (+14: Laya and LayaMLX contract classes) | wire translation, checkpoint model name, truncation flag and log (caplog), model/question errors, off-event-loop prediction, missing extra messages (laya, laya_mlx), load once with device, lazy construction, capabilities, default checkpoint, registry for both prefixes, **pyproject extras declared** | `FakeLayaAgent`, caplog, threading, `builtins.__import__` patch, `tomllib` reading pyproject | `laya.test.ts`: fake agent injection; log capture by spying on the core logger; missing module through `vi.doMock`. The test "packaging extras exist" becomes "`package.json` declares `optionalDependencies`/`peerDependenciesMeta` for `@huggingface/transformers` and `onnxruntime-node`". Off-event-loop becomes a timer-fires-during-await assertion. |
| `tests/integration/test_system_one_live.py` | 8 (+contract per backend class: local, laya, laya-mlx, jev, openrouter) | real models and APIs, latency budget, judgements whose answer is certain | env-gated skips (`SYSTEM_ONE_LIVE_*`, `TYPESAFE_API_KEY`, `OPENROUTER_API_KEY`), `pytest.mark.integration`, module-level loaded backend cache | `test/integration/system-one-live.test.ts` with `describe.skipIf(!process.env.X)` and the vitest project `integration`. Laya and MLX are always skipped in TS until the ONNX port exists. The model is cached at module scope. |
| `tests/unit/temporal/test_tool_approval_workflow.py` | 19 | `request_tool_approval` registration, idempotency, decision readback (`pending`, `approved`, `rejected`, `unknown`), pending-list removal, authorization, empty allow-list, mismatched id fall-through, planned step still receiving its decision, junk payloads ignored, decision record | `AgentWorkflow.__new__` with hand-set state; `pytest.importorskip("temporalio")` | `agent-workflow-state.test.ts`: `new AgentWorkflowState({logger: silentLogger})`. No Temporal needed and no skip. |
| `tests/unit/temporal/test_tool_approval_adapter.py` | 17 | signal payload, arguments, approve, reject, polling, heartbeat while waiting, unreachable → defer, query failure → defer, unknown never approves, the SDK timeout still bounds the wait (CancelledError propagates), approvers sent, unique ids, null handle refused, self-resolving handler (monkeypatch `_activity_workflow_id`, `_temporal_client`), outside an activity → defer, unconnected global client message | `unittest.mock.AsyncMock`/`MagicMock` handles, monkeypatch module functions, `asyncio.wait_for` | `approval-adapter.test.ts`: the fake handle `{signal: vi.fn(), query: vi.fn()}`; `vi.spyOn(internals, 'activityWorkflowId')`; the timeout case through `AbortSignal.timeout(50)` passed as `{signal}`, then `expect(...).rejects.toThrow(/abort/i)`; `pollInterval: 0.001`. |
| `tests/unit/temporal/test_approval_exports.py` | 5 | names importable and in `__all__`, every exported name resolves; **without the extra** the package imports and `temporal_tool_approval` is absent (subprocess with temporalio hidden) | `subprocess` + `sys.meta_path` blocker, importorskip | `exports.test.ts`: (1) dynamic-import `@shyftlabs/continuum-temporal` and check each name; (2) dynamic-import `@shyftlabs/continuum-temporal/types` and assert that it has `ApprovalDecision` and `TemporalConfig` and has NO `temporalToolApproval`; (3) a child process (`execa node -e`) with `NODE_PATH` lacking `@temporalio`, importing `/types` only, asserting success. |
| `tests/unit/test_hitl_approver_authorization.py` | 11 | the `is_authorized` predicate (6), source-text check of `_run_approval_step` (2), full workflow under `WorkflowEnvironment.start_time_skipping()` (3: unauthorized→authorized, authorized rejection, empty approvers) | temporalio testing env (downloads a test server), fake activities by name, `pytest.mark.temporal`, skipif when temporalio is missing | `hitl-authorization.test.ts`: predicate tests are pure; source tests read `agent-workflow-state.ts`; workflow tests use `TestWorkflowEnvironment.createTimeSkipping()` from `@temporalio/testing` + `Worker.create({connection: env.nativeConnection, workflowsPath: require.resolve('../src/workflows'), activities: {send_notification_activity: async()=>{}, run_agent_activity: async()=>({...})}})`. Mark them with the vitest project `temporal` (they need the test-server download; run in CI). |
| `tests/unit/test_issue04_temporal_eval.py` | 27 | retry-policy source text in the 4 workflow modules, `parse_step` valid/unknown/missing, ConditionalStep defaults/custom, evaluator JSON parsing (4), Ragas threshold default, secrets redaction (3; belongs to the observability group), registry thread safety, EvalCase context validation (3), AgentActivityResult null safety (2), WaitStep bounds (5), WorkflowInput payload size (2) | source introspection, threads | Split: `temporal/types.test.ts` (parse_step, conditional, wait, payload, null safety), `workflows-source.test.ts` (retry text: `initialInterval`, `backoffCoefficient`, `maximumInterval` in each workflow `.ts`), `evaluation/parse.test.ts`, `evaluation/ragas-defaults.test.ts` (does not need the API key; only the defaults `pass_threshold=0.7`, `metric_thresholds={}`; construct with deepeval mocked), `registry-concurrency.test.ts`. The redaction tests go to the observability group's plan. |
| `tests/unit/test_eval_source_type_guard.py` | 4 (parametrised over both modules) | known types pass, hostile ones rejected (`"irc' OR 1=1 --"` etc.), the allowlist is a non-empty frozenset, golden allowlist == SAMPLE_TARGETS keys | none | `scripts-shared/source-types.test.ts` against the exported guard + constants (both script variants share one implementation; assert that both exported allowlists equal the expected sets) |
| `tests/unit/test_version.py` | 2 | version matches the distribution metadata and is not a placeholder | importlib.metadata | `version.test.ts`: `__version__ === pkg.version && !== '0.0.0+unknown'` |
| `tests/e2e/test_evaluation_advanced.py` | 9 | the real LLM judge: multi-criteria, mixed scores, custom rubric, context use, consistency (high/low), empty, very long and no-expected-output responses | `skip_if_no_api_key`, `skip_on_api_error` decorator (e2e conftest), live LLM | `test/e2e/evaluation-advanced.test.ts` with `describe.skipIf(!hasLlmKey())` and a `skipOnApiError` wrapper that catches auth/quota errors and calls `ctx.skip()` |
| `tests/e2e/test_agent_run.py` | 6 (2 use EvaluatorAgent) | the evaluator used after an agent run | live LLM | ported by the agent group; this group provides `EvaluatorAgent` |
| `tests/e2e/test_memory_modes.py` | 10 (1 uses EvaluatorAgent) | the evaluator as a judge of memory behaviour | live LLM + Redis/Qdrant | ported by the memory group |

### 5.2 Tests owned by other groups that depend on this group (must still pass after this group lands)

| Test file | Tests | Dependency on this group |
|---|---|---|
| `tests/unit/agent/test_tool_approval_wiring.py` | 14 (3 temporal) | `AgentWorkflow` has `request_tool_approval`/`get_approval_decision`; source has a single `submit_approval` and `is_authorized(step, decision)`; adapter source has `deferred=True` and no `approved=True,` before `def handler`. TS: assert `AgentWorkflowState` has `requestToolApproval`/`getApprovalDecision` methods; source checks adapted to `submitApproval(` and `isAuthorized(step, decision)`; adapter source contains `deferred: true` and no `approved: true` in the failure paths. |
| `tests/unit/test_log_canary.py` | 43 (1 temporal, line ~800) | the unauthorized tool-approval log line must not contain the approver roster |
| `tests/unit/test_connector_temporal.py` | 13 | `TemporalConfig`, `TemporalConnectionError`, `TemporalClient.connect` delegating to the connector (monkeypatch `Client.connect`) → vitest `vi.mock('@temporalio/client')` |
| `tests/unit/agent/test_router_system_one.py` (29), `test_loop_system_one.py` (14), `test_approval_system_one.py` (32), `test_workflow_system_one_gate.py` (30), `test_workflow_judge_calls.py` (33) | 138 | `classify`, the question types, `require_backend`, `SystemOneError`, `system_one_disabled`, `register_backend`, `clear_classifier_cache`, FakeClassifier-like backends |
| `tests/unit/test_cli.py` (15), `tests/integration/test_cli_compose.py` (7) | 22 | mention Temporal settings/compose; no direct import of this group |
| `tests/unit/tools/test_tool_catalog_review.py`, `test_tool_pinning.py`, `test_tool_trust_enforcement.py`, `tests/unit/test_log_content_redaction.py`, `tests/e2e/test_memory_modes.py` | — | import from the root `continuum` package only; the umbrella must export the names they use |

### 5.3 Test infrastructure decisions

- **Async tests.** `pytest-asyncio` auto mode becomes plain vitest async tests.
- **monkeypatch.**
  - `settings` → direct assignment, restored in `afterEach` (snapshot and restore helper `withSettings({...})`).
  - Module functions → `vi.spyOn(internals, ...)`.
  - `builtins.__import__` → `vi.doMock(specifier, factory-that-throws)` + `vi.resetModules()`.
- **No fakeredis or respx needed** in this group. HTTP fakes are injected `fetch` functions. undici `MockAgent` is optional for any test that must use the global fetch.
- **Temporal.**
  - `@temporalio/testing` `TestWorkflowEnvironment.createTimeSkipping()`. The test server binary downloads on first run; CI caches it.
  - The tests go in a separate vitest project `temporal`, with `testTimeout: 60_000` and `pool: 'forks'`, because the native Rust core does not like threads pools.
  - Unit tests of the workflow logic use the pure state classes and need no server.
- **Live and integration.** The vitest projects `integration` and `e2e` are gated by env vars, mirroring the pytest markers `integration` and `temporal`.
- **pycompat golden fixtures.** `packages/core/test/fixtures/pycompat.json` is generated once from Python 3.13 (repr of nested dicts/lists/strings with quotes and unicode, json.dumps with and without ensure_ascii and sort_keys, isoformat samples, float str samples). The TS helpers must match it byte for byte.

---

## 6. Work packages

Effort is in agent-hours for one coding agent with this spec, including porting the listed tests.

| ID | Files (Python → TS) | Py lines | Depends on | Acceptance criteria | Effort |
|---|---|---|---|---|---|
| **07-temporal-systemone-eval-root-WP1**: System One core layer + pycompat | `system_one/types.py`, `exceptions.py`, `registry.py`, `layer.py`, `__init__.py` (+ create `packages/core/src/utils/pycompat.ts` with golden fixtures if core has not) | 911 | core group (OrchestratorError + ConfigurationError + ProviderError + PolicyDenied marker, settings zod schema with the System One keys, container `system_one_classifier`/`has_system_one_classifier`, protocols `ISystemOneClassifier`, logging); security group (`resolveActivePolicy`, policy store `check`) | `layer.test.ts` (38), `registry.test.ts` (15) green; pycompat golden tests green; `instanceof SystemOneError` true for all 7 subclasses; `instanceof ConfigurationError`/`ProviderError` true for NotConfigured/Backend; policy-denied brand on AccessDenied; `test/helpers/fake-classifier.ts` + the setup file exist for later WPs | 6 h |
| **07-temporal-systemone-eval-root-WP2**: typed wire, Jev/OpenRouter, contract suite | `system_one/backends/__init__.py`, `typed_wire.py`, `jev.py`, `testing.py` | 496 | WP1 | `contract-suite.test.ts` (4 + 7), `jev.test.ts` (21 + 7), `jev-openrouter.test.ts` (19 + 7) green; `defineSystemOneContract` published at `@shyftlabs/continuum-system-one/testing`; the bundle for `@shyftlabs/continuum-system-one` (core + jev) has no Node built-ins (checked with an `esbuild --platform=browser` build in CI) | 5 h |
| **07-temporal-systemone-eval-root-WP3**: Local NLI + Laya/Laya-MLX | `system_one/backends/local_nli.py`, `laya.py` | 338 | WP2 (contract suite, typed_wire); optional peer `@huggingface/transformers` | `local-nli.test.ts` (14 + 7), `laya.test.ts` (18 + 14) green with fakes; `system-one-live.test.ts` local-NLI cases pass when `SYSTEM_ONE_LIVE_LOCAL=1` (judgement tests and latency budget); Laya live tests are skipped with a clear reason. **Spike (non-blocking, separate ticket 07-…-WP3s):** check whether the `convaiinnovations/laya` checkpoint can be exported to ONNX and run via onnxruntime-node to within 0.002 of the Python output on the contract reference questions; write up the findings. | 5 h (+4 h spike) |
| **07-temporal-systemone-eval-root-WP4**: Temporal pure layer | `temporal/types.py`, `exceptions.py`, `config.py`, `registry.py`, `temporal/__init__.py` (split into `index.ts` + `types/index.ts`) | 676 | core group (exceptions, settings with the `TEMPORAL_*` keys); agent group (BaseAgent/AgentRunner types only) | `temporal/types.test.ts` (the issue04 parse_step/conditional/wait/payload/null-safety tests, 15), the `isAuthorized` predicate tests (6 from test_hitl), `registry-concurrency.test.ts` (1), and the parts of `test_connector_temporal.py` that use only config and exceptions; `@shyftlabs/continuum-temporal/types` builds with zero `@temporalio` imports (a lint rule `no-restricted-imports` on that dir) | 4 h |
| **07-temporal-systemone-eval-root-WP5**: Temporal workflows | `temporal/workflows/__init__.py`, `agent_workflow.py`, `sequential_workflow.py`, `parallel_workflow.py`, `loop_workflow.py` (+ `workflows/defs.ts`, `*-state.ts`) | 1,150 | WP4; pycompat (WP1) bundle-safe subset | `agent-workflow-state.test.ts` (19, from test_tool_approval_workflow); source-text tests (4 retry checks + 2 from test_hitl + 2 from test_tool_approval_wiring); the log-canary roster test; `hitl-authorization.test.ts` time-skipping workflow tests (3) green under the `temporal` project. New tests (port gaps): Sequential/Loop/Parallel happy path, the `structured` merge outputs (`pyJsonDumps` for AgentWorkflow, `pyRepr` for Parallel), the conditional branch truthy set, wait step, upfront validation failure message prefix, cancel signal → `cancelled`, and replay determinism via `Worker.runReplayHistory` on a recorded history. The worker bundle builds (`bundleWorkflowCode`) with no disallowed modules. | 10 h |
| **07-temporal-systemone-eval-root-WP6**: Temporal runtime | `temporal/activities.py`, `client.py`, `worker.py`, `human_in_loop.py`, `approval_adapter.py` | 804 | WP4, WP5; connectors group (`TemporalConnector.connect()` + `connectNative()`); agent group (`AgentRunner.run`, `AgentResponse`, `ToolApprovalRequest/Decision`, handler `{signal}` support) | `approval-adapter.test.ts` (17), `exports.test.ts` (5), the remaining `test_connector_temporal.py` cases (`TemporalClient` delegates to the connector), plus new tests: the activity never throws and maps errors; the heartbeat interval is cleared; `WorkerManager.start/stop` idempotency against `TestWorkflowEnvironment`; `HumanInLoopManager.escalate` with and without the handler (warning text); `TemporalClient` default id format and timeout. A cross-language smoke test (CI job, optional): a Python client starts `AgentWorkflow` on a TS worker and reads `WorkflowResult` equal to the Python-worker result for the same fake activities. | 8 h |
| **07-temporal-systemone-eval-root-WP7**: Evaluation core | `evaluation/types.py`, `evaluator_agent.py`, `langfuse_datasets.py`, `evaluation/__init__.py` | 1,043 | agent group (BaseAgent, AgentConfig, AgentMemoryConfig, AgentResponse, ResponseStatus, TokenUsage.add, AgentConfigurationError); llm group (`LLMClient.chat`, `LLMConfig`); observability group (Langfuse wrapper: `get_dataset`, `create_dataset`, `create_dataset_item`, `score`, raw client with `fetchTrace` and `DatasetItem.link`) | `evaluation/parse.test.ts` (4 from issue04), EvalCase context tests (3), new unit tests: `computeOverall` threshold overwrite; `toDict` underscore stripping and the `pyIsoformatUtc` format; `fromDict` round trip; `_judgeCriterion` with a fake `llm_client` (valid JSON, fenced JSON, parse failure metadata, exception path, clamp, null reasoning → "None"); exact prompt text snapshot; `execute()` JSON-payload and fallback paths; `LangfuseDatasetClient` with a fake wrapper (score names, `passed=True` comment, item input/metadata shapes, fetch mapping, swallowed errors). `evaluation-advanced.test.ts` e2e (9) passes with an LLM key. | 7 h |
| **07-temporal-systemone-eval-root-WP8**: DeepEval + RAGAS-on-deepeval | `evaluation/deepeval_eval.py`, `ragas_eval.py` | 435 | WP7; deepeval npm 0.9.x (optional peer) | `ragas-defaults.test.ts` (1 from issue04) and new mocked tests (`vi.mock('deepeval')` with fake metric classes): name-based score mapping, threshold metadata, the all-or-nothing ERROR on a throw, compute-overall overwrite, the ragas flows (no key → `OPENAI_API_KEY not set`, unknown metric skipped, no metrics → error, NaN → 0, per-metric thresholds in metadata). The missing-deepeval message names `npm install deepeval`. One opt-in live test per evaluator gated by `OPENAI_API_KEY`. | 4 h |
| **07-temporal-systemone-eval-root-WP9**: Dataset scripts | `evaluation/build_golden_dataset.py`, `generate_eval_dataset.py` (→ `scripts/*.ts` + `src/scripts-shared/{source-types,csv,rag,report,random}.ts`) | 1,341 | WP7, WP8; `openai` npm | `source-types.test.ts` (4 parametrised → 8 cases) green; new unit tests: CSV parser (quotes, commas, newlines), `_cleanSectionLabel` (Repealed/Renumbered/[Reserved], `§ 1 – Tax imposed]`), `makeQuestion`/`makeExpectedOutput` per source type, SSE line parser over a fake stream (`data:` token/done events, junk lines), `_citationsToContext`, `buildDocContext` char caps; `printSummary` output snapshot. Both scripts run `--help` successfully via tsx. No live run required. | 6 h |
| **07-temporal-systemone-eval-root-WP10**: Umbrella root | `src/continuum/__init__.py` → `packages/continuum/src/index.ts`, `src/temporal.ts`, `src/version.ts` generation | 445 | **every other group's public API**, plus WP1–WP8 of this group | `version.test.ts` (2) green; an `exports.test.ts` that asserts every name of the Python root `__all__` (168 names, mapped through the documented camelCase rule for functions: `get_container → getContainer` etc., plus classes unchanged) is exported from `continuum` or (for the 10 Temporal runtime names) from `continuum/temporal`; the evaluation names are exported; `AgentMemoryScope` is an alias of the agent `MemoryScope`; `import 'continuum'` works with no `@temporalio/*` installed (a child-process test). Root-level consumer tests from other groups (tool trust/pinning/catalog, log redaction) import successfully. | 3 h |

**Ordering and parallelism.**

- WP1 → WP2 → WP3 is the System One chain.
- WP4 → WP5 → WP6 is the Temporal chain. It can start in parallel with WP1 once the core exceptions and settings exist; WP5 needs only the pycompat subset from WP1.
- WP7 → WP8 → WP9 is the evaluation chain. It needs the agent and llm groups' BaseAgent/LLMClient.
- WP10 comes last.
- Total about 58 agent-hours, plus a 4 h Laya ONNX spike.

**Definition of done for the group.**

- Every ported test listed in §5.1 passes (live/e2e under their env gates).
- The other-group tests in §5.2 that depend on this group pass.
- The `docs/port/known-quirks.md` entries for §4 item 22 exist.
- The pycompat golden fixtures match Python output byte for byte.
- A Python client can start `AgentWorkflow` on a TS worker (optional CI job).
