# 08 — Tests, Tooling, Docs, Playground, Scripts

Source: `shyftlabs/continuum` v2.1.0 (clone at `reference/continuum-python`). I read the following in full or in part:

- All four conftest files: `tests/conftest.py`, `tests/e2e/conftest.py`, `tests/unit/system_one/conftest.py`, `tests/integration/test_llm/conftest.py`.
- The only non-Python test asset: `tests/integration/redis_tls/gen_certs.sh`.
- 36 test files across every subfolder:
  - `unit/`: `test_version`, `test_docs_agent_imports`, `test_framer_component_in_sync`, `test_log_canary`, `test_cli`, `test_connector_redis`, `test_streaming_handoffs`
  - `unit/llm`: `test_provider_matrix_structured_output`, `test_headroom_client`, `test_client`
  - `unit/system_one`: `test_contract_suite`, `test_layer`
  - `unit/temporal`: `test_tool_approval_workflow`
  - `unit/tools`: `test_mcp_function`, `test_tool_pinning`
  - `unit/memory`: `test_filtered_memory`
  - `unit/security`: `test_secrets_guard`
  - `unit/agent`: `test_router_system_one`
  - `unit/agent/trace`: `test_trace_store`, `test_trace_fork_debate`
  - `unit/observability`: `test_metrics_full`
  - `integration/`: `test_redis_session`, `test_trace_store_redis`, `test_cli_compose`, `test_system_one_live`, `test_memory_system`, `test_session_adversarial`, `test_redis_session_tls`, `test_llm_client`, `test_memory_background_write`, `test_session_memory`, `test_memory_scenarios`, `test_memory_adversarial_integration`, `test_session_preflight_redis`, `test_memory_leak`, `test_milvus_memory`
  - `e2e/`: `test_agent_run`, `test_decision_trace`, `test_agent_tools`, `test_memory_modes`
- Grep-level scans of all 224 test files: markers, mocks, env vars, skips, fakes, and patch targets.
- Root files: `pyproject.toml`, `requirements.txt`, `docker-compose.yml` (a symlink to `src/continuum/infra/docker-compose.yml`), `temporal/` (a symlink to `src/continuum/infra/temporal/`), `scripts/*` (3 files), `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `docs/versioning.md`.
- `.github/workflows/*` (3 files), `.pre-commit-config.yaml`, `.editorconfig`, `.mcp.json`.
- Every `docs/` file. Large files (`index.html`, the `.md` pages) were read by heading and section map.
- `docs/framer/*`, every `playground/` app (docstrings, routes, ports, modes, imports), and `src/continuum/cli.py` (commands).

Target: a pnpm monorepo for the TS port. Package names follow the sibling plans 01–07 (`packages/<name>` → npm `@shyftlabs/continuum-<name>`). If the master plan renames a package, keep the relative paths below and change only the package root.

---

## 1. Test suite anatomy

### 1.1 Counts per folder (from `tests_inventory.json`; "tests" counts `def test_*` / `async def test_*` before parametrisation)

| Folder | Files with tests | Test functions | Lines | Notes |
|---|---|---|---|---|
| `tests/` (root) | 1 (`conftest.py`) | 1* | 174 | *`test_id` fixture counted as a test. 0 real tests. |
| `tests/unit/` (root files) | 65 | 1,109 | 19,017 | Cross-cutting. Includes 4 legacy `test_issue0{1..4}_*.py` files (72 tests) that CI excludes. |
| `tests/unit/agent/` (excl. `trace/`) | 33 | 419 | 8,393 | Workflows, approval, routing, smart layer, System One seams |
| `tests/unit/agent/trace/` | 21 | 83 | 2,435 | Decision trace, fork/resume per workflow |
| `tests/unit/llm/` | 24 | 313 | 5,013 | Client, providers, headroom, context window, structured output |
| `tests/unit/memory/` | 10 | 93 | 1,837 | Filtered memory (mem0 seam), intelligence, policy gates |
| `tests/unit/observability/` | 5 | 71 | 898 | Metrics, span capture, telemetry redaction |
| `tests/unit/security/` | 1 | 17 | 178 | Secrets guard |
| `tests/unit/system_one/` | 8 (+conftest) | 129 | 1,961 | Layer, registry, backends (Jev, OpenRouter, Laya, local NLI), contract suite |
| `tests/unit/temporal/` | 3 | 41 | 668 | Approval adapter/workflow/exports (need `temporalio`) |
| `tests/unit/tools/` | 15 | 454 | 7,482 | MCP function/util/resources/catalogue, pinning, trust, attention, approval gate |
| `tests/integration/` | 20 (+2 non-test) | 214 | 6,409 | Real Redis/Qdrant/Milvus/LLM/Docker. 4 files are actually infra-free (§1.4). |
| `tests/integration/test_llm/` | 0 (conftest only) | 2* | 73 | *Fixtures `test_model` and `test_max_tokens` counted as tests. No test module uses this folder: orphan fixtures. |
| `tests/e2e/` | 13 (+conftest) | 60 | 3,911 | All need a live LLM key. Some also need Redis and mem0/Qdrant. |
| **Total** | **218 test modules** | **3,006** (3,003 real) | **58,449** | |

Playground tests are not collected, because `testpaths = ["tests"]`. They are listed in §7, and they add 196 more test functions: `test_server_trust.py` 89, `test_workflows.py` 57, `test_system_one_approval.py` 28, `test_memory_list.py` 15, `test_agent_logging.py` 6, plus the live scripts `hidden_char_test.py` 1 and `memory_provenance_test.py` 1.

### 1.2 Configuration (`pyproject.toml [tool.pytest.ini_options]`)

- `testpaths = ["tests"]`. `asyncio_mode = "auto"`, so every `async def test_*` runs without a marker. The 437 explicit `@pytest.mark.asyncio` marks across 36 files are redundant.
- `filterwarnings = ["ignore::DeprecationWarning"]`.
- Coverage: `source = src/continuum`. Omitted: tests, `__pycache__`, playground. `fail_under = 0`, `show_missing`. `exclude_lines`: `pragma: no cover`, `def __repr__`, `if TYPE_CHECKING:`, `__main__`, `pass`, `raise NotImplementedError`. HTML output goes to `htmlcov`.
- Dev extras: `pytest>=8.3`, `pytest-asyncio>=0.24`, `pytest-cov`, `pytest-mock` (**unused**: 0 `mocker` uses), `pytest-timeout` (**unused**), `pytest-xdist` (**unused** in CI), `fakeredis>=2.21` (used by 1 file), `respx` (**unused**: 0 uses), `ruff==0.14.10`, `mypy>=1.13`, `pre-commit>=4`.
- Other extras that some tests need: `temporal` (`temporalio>=1.23`), `eval` (`deepeval`, `ragas`), `embeddings` (`sentence-transformers`), `laya`, `laya-mlx`, `headroom-local` (`headroom-ai>=0.28,<0.30`), `headroom-local-ml`, `cohere`.
- Root conftest guards: it prepends the repo's `src/` to `sys.path` (to defeat stale `.pth` editable installs) and runs `load_dotenv(<repo>/.env)` before imports. It also installs a session-scoped `event_loop`.

### 1.3 Markers

| Marker | Declared meaning | Files using it | Reality / TS mapping |
|---|---|---|---|
| `unit` | no external deps | 3 (`test_cli`, `test_tool_pinning`, +1) | Unit is implied by location. TS: the vitest project `unit` (by path). |
| `integration` | needs running services | 20 | All of `tests/integration/*` except `__init__`. TS: project `integration`. |
| `e2e` | needs all services | 12 | Every e2e module. TS: project `e2e`. |
| `slow` | >5 s | **0** | Declared, never used. Drop it. Long tests get `{ timeout }` per test. |
| `live_mcp` | needs `MCP_SERVER_URL` | **0** | Declared, never used. Drop it. If needed later, `requires.env("MCP_SERVER_URL")`. |
| `redis` | live Redis | 2 (`test_trace_store_redis`, `test_session_preflight_redis`) | TS: the `requires.redis()` guard (§2). |
| `milvus` | live Milvus | **0** | The `real_milvus` fixture skips instead. TS: `requires.milvus()`. |
| `temporal` | live Temporal | 1 | TS: `requires.temporal()`. |
| `asyncio` | — | 36 files, 437 marks | Redundant. TS: native async tests. |
| `parametrize` | — | 23 files, 54 decorators | `it.each` / `describe.each`. |
| `skipif` | — | 7 files, 20 uses | `it.skipIf` / `describe.skipIf`. |
| `xfail` | — | 5 (`test_session_adversarial` ×3, `test_memory_scenarios` ×2) | `it.fails` (strict semantics: unexpected pass = failure). |
| `usefixtures` | — | 4 | Explicit `beforeEach` / `test.extend`. |

Python CI (`.github/workflows/ci.yml`) runs only:

- job `Lint`: `ruff check .` and `ruff format --check .`;
- job `Tests (3.13)`: `pytest tests/unit --ignore-glob='tests/unit/test_issue*.py' -q`, with `.[dev]` only.

So integration, e2e, mypy and the temporal-extra tests are **not gated in CI**. Unit tests that `importorskip("temporalio"/"mem0")` skip where the extra is missing. `mem0ai` is a core dependency, so mem0 tests do run.

### 1.4 Live-service tests: what each one needs

Defaults come from `tests/conftest.py` unless a file hardcodes its own config.

| File | Tests | Needs | Env vars read (default) | Skip behaviour |
|---|---|---|---|---|
| `integration/test_cli_compose.py` | 7 | Docker CLI + daemon (`docker compose config` only; no images pulled) | `MINIO_ROOT_PASSWORD` (autouse fixture sets a dummy), `SESSION_REDIS*` interpolation | `skipif(not _docker_ok())` |
| `integration/test_handoff_depth_adversarial.py` | 12 | **none** (AsyncMock/MagicMock) | — | — |
| `integration/test_handoff_stack_cleanup_adversarial.py` | 3 | **none** (`_FakeToolCall`) | — | — |
| `integration/test_handoff_summarization_adversarial.py` | 20 | **none** (`_FakeLLM`) | — | — |
| `integration/test_memory_background_write.py` | 13 | **none** ("mocked provider + memory client — no Redis, no mem0") | — | — |
| `integration/test_llm_client.py` | 6 | Live LLM | `OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`; `DEFAULT_LLM_MODEL` (`gemini/gemini-2.5-flash`) | skip without a key; skip on an "expired/invalid" error |
| `integration/test_memory_system.py` | 17 | mem0 + Qdrant :6333 + embedder/LLM key (OpenAI by default) | settings: `QDRANT_*`, `OPENAI_API_KEY`, `EMBEDDER_PROVIDER`, `MEMORY_*` | skip when `MemoryClient().is_enabled` is false |
| `integration/test_memory_leak.py` | 8 | same as above | same | same |
| `integration/test_memory_scenarios.py` | 14 (2 xfail) | same | same | same |
| `integration/test_memory_stress.py` | 8 | same | same | same |
| `integration/test_memory_adversarial_integration.py` | 18 | mem0 + Qdrant :6333 + Milvus :19530 + key | `VECTOR_STORE_PROVIDER` swap, `MEMORY_HISTORY_DB_PATH`, `QDRANT_*`, `MILVUS_*` | `importorskip("mem0")`; skip when memory is off or a backend client cannot enable |
| `integration/test_qdrant_memory.py` | 3 | Qdrant | `QDRANT_HOST` (localhost), `QDRANT_PORT` (6333) | the `real_qdrant` fixture skips |
| `integration/test_milvus_memory.py` | 3 | Milvus | `MILVUS_URI` (`http://localhost:19530`), `MILVUS_TOKEN` ("") | the `real_milvus` fixture skips (also when `pymilvus` is missing) |
| `integration/test_redis_session.py` | 5 | Redis :6380 | **hardcoded** `localhost:6380`, password `sdk123456789` | skip when the provider fails to init |
| `integration/test_session_adversarial.py` | 43 (3 xfail) | Redis :6380 | **hardcoded** (same), prefix `orchestrator:session` | `importorskip("redis")`, skip per provider |
| `integration/test_session_memory.py` | 14 | Redis via settings | `SESSION_REDIS_HOST/PORT/PASSWORD` | skip |
| `integration/test_session_preflight_redis.py` | 6 | Redis :6380 (LLM mocked) | settings | skip |
| `integration/test_trace_store_redis.py` | 4 | Redis (settings; db 0) | `SESSION_REDIS_*` | skip when ping fails; cleans `test:trace:integration:*` |
| `integration/test_redis_session_tls.py` | 2 | `redis-sdk-tls` on :6381 (compose profile `tls-test`) + certs from `gen_certs.sh` | — (port hardcoded) | skip when certs or the service are missing |
| `integration/test_system_one_live.py` | 8 | Local NLI model (~0.5 GB), Laya (~1 GB, `[laya]`), Laya-MLX (Apple Silicon), Jev API, OpenRouter | `SYSTEM_ONE_LIVE_LOCAL=1`, `SYSTEM_ONE_LIVE_LOCAL_MODEL` (`cross-encoder/nli-deberta-v3-small`), `SYSTEM_ONE_LIVE_LAYA=1`, `SYSTEM_ONE_LIVE_LAYA_MLX=1`, `TYPESAFE_API_KEY`, `SYSTEM_ONE_LIVE_JEV_MODEL`, `OPENROUTER_API_KEY`, `SYSTEM_ONE_LIVE_OPENROUTER_MODEL` | one `skipif` per backend |
| `integration/test_llm/conftest.py` | — | (fixtures for a live OpenAI client) | `TEST_OPENAI_MODEL` (`gpt-4o-mini`), `DEFAULT_LLM_MAX_TOKENS` (100) | — |
| `e2e/test_agent_run.py` | 6 | Live LLM (Redis optional; memory/session disabled per agent) | key vars + `DEFAULT_LLM_MODEL` | `skip_if_no_api_key` + `@skip_on_api_error` |
| `e2e/test_agent_handoffs.py` | 3 | Live LLM | same | same |
| `e2e/test_agent_tools.py` | 8 | Live LLM + in-file fake MCP servers | same | same |
| `e2e/test_agent_edge_cases.py` | 13 | Live LLM + Redis session + fake MCP servers | same + `SESSION_REDIS_*` | same |
| `e2e/test_decision_trace.py` | 1 | Live LLM + Redis (`decision_trace_store=redis`) | same | same |
| `e2e/test_decision_trace_fork.py` | 1 | same | same | same |
| `e2e/test_decision_trace_multi_agent.py` | 1 | same | same | same |
| `e2e/test_decision_trace_phase56.py` | 2 | same | same | same |
| `e2e/test_decision_trace_streaming.py` | 3 | same | same | same |
| `e2e/test_decision_trace_workflow.py` | 3 | same | same | same |
| `e2e/test_evaluation_advanced.py` | 9 | Live LLM (evaluator) | same | also skips when the evaluator output is truncated |
| `e2e/test_memory_modes.py` | 10 | Live LLM + Redis + mem0/Qdrant + OpenAI embedder | same + `QDRANT_*`, `MEMORY_*` | skip when memory is off |

Unit tests that need something beyond `.[dev]`:

| Need | Files |
|---|---|
| `temporalio` | `unit/temporal/*` (3 files), part of `test_log_canary.py`, `test_issue04_temporal_eval.py`, `test_hitl_approver_authorization.py` |
| `mem0` private seam | `unit/memory/test_filtered_memory.py`, `test_memory_adversarial.py`, `test_connector_vector_store.py` (`mem0.configs.vector_stores.milvus`) |
| `fakeredis` | `test_session_identity.py` |
| The docs tree being present | `test_docs_agent_imports.py` (parses `docs/agent.md`), `test_docs_session_examples.py`, `test_framer_component_in_sync.py` (sha256 of `docs/index.html` vs the stamp in `docs/framer/ContinuumDocs.tsx`) |
| An installed distribution | `test_version.py` (`importlib.metadata.version("shyftlabs-continuum")`) |
| The playground present | `test_local_shop_resources.py` (MCP resources of the local-shop server) |
| `CONTINUUM_ALLOW_INSECURE` | `test_session_identity`, `test_connector_redis`, `test_session_fallback_mode`, `test_connector_vector_store`, `security/test_secrets_guard` |

### 1.5 Mocking style in the Python suite (this drives the TS helper design)

- `unittest.mock` in 104 files: `AsyncMock` 90, `MagicMock` 90. `patch("continuum.…")` in 34 files. Top patch targets:
  - `llm.client.setup_langfuse` (35)
  - `observability.decorators.observe` (28)
  - `llm.client.get_provider` (24)
  - `agent.runner.get_container` (7)
  - `session.providers.redis.logger` (5)
  - `observability.trace_context.*` (4)
  - `error_reporter.report_error` (3)
  - `core.container.get_container` (3)
  - `config.settings` (3)
  - `agent.workflow.router.*` (3)
  - `agent.execution.executor.*` (3)
- `monkeypatch` in 74 files, mostly `monkeypatch.setattr(settings, "<field>", value)` and `setenv`. `caplog` in 18, `capsys` in 2, `tmp_path` in 10.
- `httpx.MockTransport` in 3 files (Headroom client and Jev/OpenRouter backends). No network mocking library is used.
- 196 in-file fake classes, mainly:
  - ~20 log `Collector` handlers;
  - 8 `FakeRunner` copies in the `trace_fork_*` files;
  - 4 copies of `_FakeFn` / `_FakeToolCall` / `_StubHandoff`;
  - 4 `TrackedClient` memory-cleanup wrappers;
  - the e2e fake MCP servers (`CalculatorMCPServer`, etc.);
  - `FakeLangfuse`, `FakeMilvusClient`, `FakeCrossEncoder`, `FakeLayaAgent`, `_StubKompress`, `FakeChunk` / `FakeDelta` / `FakeChoice` (provider stream shapes), `MockProvider`, `_DummyConnector`, `FakeTrace` / `FakeTracingManager` / `FakeParent`.
- The suite ships **no** recorded LLM fixtures or cassettes. Every e2e test calls a live provider.
- A shipped test kit exists: `continuum.system_one.testing.SystemOneContract`, a base class that third-party System One backends subclass.

---

## 2. Fixture and fake catalogue → exact vitest equivalents

All shared helpers live in a private workspace package, **`packages/test-utils`** (`@shyftlabs/continuum-test-utils`, `"private": true`). The only exception is the contract kit, which ships publicly (last row). Each runtime package lists test-utils as a devDependency.

| Python fixture / helper (location) | Scope / semantics | vitest equivalent (file in `packages/test-utils/src/`) |
|---|---|---|
| `event_loop` (root conftest; again in `test_llm/conftest`) | one session-wide asyncio loop | **Not ported.** vitest awaits async tests natively. Config `pool: "forks"` keeps global singletons (container, settings) per file, matching pytest's per-process state. Use `poolOptions.forks.singleFork: true` for the `integration` and `e2e` projects only, because their real-service fixtures share ports and prefixes. |
| `sys.path` guard + `load_dotenv(.env)` (root conftest) | load the repo `.env` before imports | `setup/load-env.ts`, listed in every project's `setupFiles`: `try { process.loadEnvFile(new URL("../../../.env", import.meta.url)) } catch {}`. Node ≥22 has `loadEnvFile`. Bun auto-loads `.env`. Under Deno, `--env-file` is passed by the CI script. No `dotenv` dependency. |
| `test_id` | `f"test-{uuid4().hex[:12]}"` | `fixtures.ts`: `test.extend({ testId: async ({}, use) => use(\`test-${randomUUID().replaceAll("-","").slice(0,12)}\`) })`. Export it as `test` (an extended `it`). Ported files `import { test } from "@shyftlabs/continuum-test-utils"`. |
| `session_id`, `user_id` | `sess-{test_id}`, `user-{test_id}` | the same `test.extend`, derived from `testId` |
| `real_redis` | async Redis on `SESSION_REDIS_HOST/PORT/PASSWORD` (localhost/6380/`sdk123456789`), `decode_responses=True`; skip if ping fails; `aclose` | `services.ts` `realRedis` fixture: `new Redis({host, port, password: pw \|\| undefined, lazyConnect: true, maxRetriesPerRequest: 0})`, then `await r.connect(); await r.ping()`. On error, call `ctx.skip("Redis not available on port 6380")`. After the test, `quit()`. ioredis returns strings by default, which matches `decode_responses`. |
| `real_qdrant` | `QdrantClient(host, port)` with `get_collections()`; skip | `realQdrant`: `new QdrantClient({ host, port })` from `@qdrant/js-client-rest`, `await getCollections()`, skip on error |
| `real_milvus` | `MilvusClient(uri, token)` with `list_collections()`; skip (and when `pymilvus` is missing) | `realMilvus`: dynamic `import("@zilliz/milvus2-sdk-node")` (skip if missing), `new MilvusClient({ address: uri, token })`, `listCollections()`, skip on error, `closeConnection()` |
| `real_llm_client` | `LLMClient(LLMConfig(model=DEFAULT_LLM_MODEL or gemini/gemini-2.5-flash, temperature=0, max_tokens=256), enable_langfuse=False)` | `realLlmClient` fixture with the same values (`new LLMClient({ config: new LLMConfig({ model, temperature: 0, maxTokens: 256 }), enableLangfuse: false })`) |
| `container` | `reset_container()`, `get_container()`, yield, reset | `container` fixture: `resetContainer(); await use(getContainer()); resetContainer()` |
| `skip_if_no_api_key()` (e2e conftest; duplicated in `test_llm_client.py`) | skip unless `OPENAI_API_KEY`, `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` is set | `env.ts`: `export const hasLlmKey = () => ["OPENAI_API_KEY","GEMINI_API_KEY","ANTHROPIC_API_KEY"].some(k => process.env[k])`. Use `describe.skipIf(!hasLlmKey())` at file level, which is cleaner than per-test calls and has the same effect. |
| `@skip_on_api_error` | walk `__cause__` and `__context__`; skip when the text contains any of `expired`, `api_key_invalid`, `invalid_argument`, `api key`, `renew` | `skipOnApiError(fn)` returns `async (ctx) => { try { await fn(ctx) } catch (e) { if (chainText(e).match(/expired\|api_key_invalid\|invalid_argument\|api key\|renew/)) ctx.skip(...); throw e } }`. `chainText` walks `e.cause` (JS's single chain) and, for `AggregateError`, also `errors[]`. |
| `test_model`, `test_max_tokens`, `llm_client`, `llm_client_with_langfuse` (`integration/test_llm/conftest.py`) | orphan fixtures (no module uses them) | **Not ported.** Note it in the parity exceptions file (§3.4). |
| `FakeClassifier` + `fake_classifier_cls` (`unit/system_one/conftest.py`) | scripted backend: `kinds`, `structured_state`, `egress`, `max_questions`, `model`, `answer`, `raw_confidence`, `usage`; records `calls`; raises `SystemOneCapabilityError` for an undeclared kind; `_default_answer` (binary 0.8/0.2; choice 0.6 for the first label and 0.4/(n-1) for the rest; score uniform) | `system-one/fake-classifier.ts`: a class with the same constructor options (camelCase) and the same default answers. The arithmetic must match exactly, because tests compare floats. Plan 07 WP1 creates `packages/system-one/test/helpers/fake-classifier.ts`; that file only re-exports from test-utils, because agent-package tests (`test_router_system_one`, `test_loop_system_one`, `test_workflow_*_system_one*`, `test_approval_system_one`) import it across packages. |
| `_clean_system_one_state` (autouse in `unit/system_one/`, re-declared in `test_router_system_one.py` and others) | patch `settings.system_one_backend=None` and `system_one_disabled=False`; reset the container; clear the classifier cache before and after | `system-one/clean-state.ts` `useCleanSystemOneState()`: registers `beforeEach` / `afterEach` that call `overrideSettings({systemOneBackend: null, systemOneDisabled: false})`, `resetContainer()` and `clearClassifierCache()`. Called once at the top of each ported file. A test-utils self-test greps every `*system-one*.test.ts` for the call (a guard, in the spirit of the dynamic-rules rule). |
| `monkeypatch.setattr(settings, "x", v)` (74 files) | auto-restored attribute patch | `settings.ts` `overrideSettings(partial)`: snapshots the touched keys of the live settings singleton, assigns, and registers restore through `onTestFinished`. The settings object from plan 06/core must be a mutable singleton, as in Python, because tests rely on live reads. |
| `monkeypatch.setenv` / `delenv` | auto-restored env change | `vi.stubEnv(k, v)` / `vi.stubEnv(k, undefined)`, plus `unstubEnvs: true` in the vitest config |
| `monkeypatch.setattr(obj, "method", AsyncMock(...))` | — | `vi.spyOn(obj, "method").mockResolvedValue(...)`, plus `restoreMocks: true` in the config |
| `MagicMock()` / `AsyncMock()` | auto-attribute mocks | `vi.fn()` / `vi.fn().mockResolvedValue()`. **No auto-attribute mocks**: build explicit typed stubs with `stub<T>(partial: Partial<T>): T` (`stub.ts`, three lines, an `as unknown as T` cast). This removes the "MagicMock auto-creates `gateway_mode`" class of bugs documented in `test_streaming_handoffs.py`. |
| `MagicMock(spec=MemoryService)` | spec-checked mock | `stub<MemoryService>({ searchMemories: vi.fn(async () => [...]) })`. Type-checking takes the place of `spec`. |
| `patch("continuum.llm.client.setup_langfuse")` (35) | silence Langfuse setup | prefer the DI seam `new LLMClient({ enableLangfuse: false })`. Where the module function is called unconditionally, use `vi.mock("../src/langfuse-setup.js", () => ({ setupLangfuse: vi.fn() }))`. **Rule:** each `patch()` target in Python becomes a `vi.mock` of the TS module that owns the symbol (the file maps in plans 01–07). Hoisted `vi.mock` is file-wide, so `with patch(...)` blocks that patch only part of a file become `vi.spyOn` on the module namespace object. That needs live ESM bindings, which vitest provides for `vi.mock` factories. |
| `patch("continuum.llm.client.get_provider")` (24) | fake provider | `vi.mock("@shyftlabs/continuum-llm/providers", ...)`, or better, pass `provider` through the LLMClient option that plan 03 exposes for tests |
| `patch("continuum.agent.runner.get_container")` (7) | inject container | `new AgentRunner({ container })` (constructor DI already exists in Python too) |
| `patch("...logger")` (`session.providers.redis.logger`, etc.) | assert log calls | `captureLogs()` (next row) instead of patching loggers |
| `caplog` (18) and the ~20 hand-rolled `Collector(logging.Handler)` classes | capture records (message plus `extra`) | `logs.ts` `captureLogs({ level: "debug", logger: "continuum" })`: attaches a handler to the TS logging facade from plan 06. It returns `{ records, text(): string[] }`, where `text()` gives the rendered message plus `extra[key]=…`, identical to `test_log_canary`'s Collector. Restored in `onTestFinished`. `assertClean(rendered, path)` and the canary constant are exported for the canary suite. |
| `capsys` (2) | capture stdout/stderr | `captureStdio()`: `vi.spyOn(process.stdout, "write")` and the same on stderr, joined. The CLI's `main(argv)` returns an exit code and prints through `console.*`, so the CLI tests spy on `console.log` and `console.error`. |
| `tmp_path` (10) | temp dir per test | `tmpDir` fixture: `await mkdtemp(join(tmpdir(), "continuum-"))`, removed with `rm -rf` after use |
| `fakeredis.aioredis.FakeRedis(decode_responses=True)` (`test_session_identity`) | in-process Redis | `ioredis-mock` (devDependency; plan 02 already names it for the trace store). One shared instance per test, like `shared = FakeRedis(...)`. |
| `httpx.AsyncClient(transport=httpx.MockTransport(handler))` (3) | intercept HTTP | `fetch.ts` `mockFetch(handler: (req: Request) => Response \| Promise<Response>)` returns a `typeof fetch`. The TS clients (Headroom, Jev, OpenRouter) take a `fetch` option (plans 03/07), so no undici MockAgent is needed and it works on Bun and Deno. |
| `pytest.importorskip("temporalio")` / `("mem0")` / `("redis")` | skip when an optional dep is missing | `optional.ts` `canImport(spec)`: `try { await import(spec); return true } catch { return false }`. Use top-level `describe.skipIf(!(await canImport("@temporalio/workflow")))` (allowed in ESM test files). |
| `pytest.mark.parametrize(..., ids=...)` | parametrised tests | `it.each(rows)("%s", ...)` or `it.each(rows)("$label", ...)`. Titles reproduce the pytest id (`[label]`) so the parity map (§3.4) can match them. |
| `pytest.mark.xfail(strict=True)` | expected failure | `it.fails(...)` |
| `pytestmark = pytest.mark.skipif(not COMPONENT.exists(), ...)` | file-level skip | `describe.skipIf(!existsSync(path))` |
| Class grouping `class TestX:` | — | `describe("TestX", () => {...})` |
| Class-scoped "module singleton" (`_local_backend` in `test_system_one_live`) | load one model per module | module-level `let` plus `beforeAll` |
| `SystemOneContract` (shipped, `continuum/system_one/testing.py`) | a base class whose `test_*` methods run against `make_classifier()` / `make_failing_classifier()`, plus a `latency_budget_ms` attribute. Meta-tests call single checks and expect an `AssertionError`. | **Ships publicly** as `@shyftlabs/continuum-system-one/testing`. It exports (a) `systemOneContractChecks`, a record of named async check functions `(ctx: { makeClassifier, makeFailingClassifier, latencyBudgetMs }) => Promise<void>` that throw `AssertionError` (from `node:assert`, which works on Bun and Deno), and (b) `defineSystemOneContract(name, ctx)`, which registers one `it` per check through a runner-agnostic `{ describe, it }` passed by the caller, so it works with vitest, `bun:test` and `node:test`. The meta-tests ("suite catches a broken backend") call `await expect(systemOneContractChecks.answerKeysMatchQuestionIds({ ...ctx, makeClassifier: () => new Dropping() })).rejects.toThrow(AssertionError)`. |
| `FakeRunner` (8 copies in `unit/agent/trace/test_trace_fork_*`) | records one LLM step into the context's recorder; `ensure_recorder`, `persist_decision_trace`, `save_turn` | `fakes/fake-runner.ts`, consolidated once. Per-file variants (loop, reflection and supervised have two each) become constructor options (`responses`, `failOnStage`). |
| `_FakeFn` / `_FakeToolCall` / `_StubHandoff` (4 files) | tool-call shapes | `fakes/tool-calls.ts`: `fakeToolCall(name, args, id?)` builds a real `ToolCall` / `FunctionCall` from `@shyftlabs/continuum-llm` types (no fake class needed in TS); `stubHandoff(target)` |
| `TrackedClient` / `TrackedSession` (4+1 integration files) | wrap `MemoryClient`/`SessionClient` and record created ids for cleanup | `fakes/tracked.ts`: `trackedMemoryClient(inner)` / `trackedSessionClient(inner)` return a Proxy that records `userId` / `agentId` / `sessionId` arguments. The fixture's teardown calls `deleteAll` for each id. |
| e2e fake MCP servers (`CalculatorMCPServer` etc. in `test_agent_tools.py`, `test_agent_edge_cases.py`) | duck-typed MCP server: `name`, `context_config`, `connect`, `cleanup`, `list_tools(metadata)`, `call_tool(name, args)` returning `CallToolResult`, plus `call_log` | `fakes/fake-mcp-server.ts`: `fakeMcpServer({ name, tools: Tool[], call: (name, args) => CallToolResult })` implements the `MCPServer` interface from plan 04, using `@modelcontextprotocol/sdk/types.js` types |
| `FakeLangfuse`, `FakeMilvusClient`, `FakeCrossEncoder`, `FakeLayaAgent`, `_StubKompress`, `StubManager`, `FakeChunk`/`FakeDelta`/`FakeChoice`, `FakeResponse`/`FakeUsage`, `MockProvider`, `_DummyConnector`, `FakeTrace`/`FakeTracingManager`/`FakeParent`, `_FakeSession`, `_FakeStreamCM`, `_FakeLLM`, `_FakeAgent`/`_FakeCtx`, `StubWorkflowAgent`, `_FakeForkable`, `FakeWorkflow` | single-file fakes | Stay local to the ported test file, written as typed object literals. Provider stream shapes (`FakeChunk`…) use the real SDK types (`openai` `ChatCompletionChunk`, `@anthropic-ai/sdk` stream events), so a provider SDK type change breaks compilation instead of silently passing. |
| `assert_mem0_seam_intact` tripwire (`unit/memory/test_filtered_memory.py`) | checks that private mem0 methods still exist | Owned by plan 05. The TS equivalent asserts the shape of whatever mem0 adapter plan 05 chose. If plan 05 uses mem0's TS SDK (`mem0ai/oss`), it is the same kind of tripwire on that package's private method names. |
| `gen_certs.sh` (TLS CA + server cert) | test infra | Moved verbatim (shell, language-agnostic) to `packages/session/test/integration/redis_tls/gen_certs.sh`. Output stays in `certs/` (git-ignored). The compose volume path changes (§5.9). |

Vitest config defaults (root `vitest.workspace.ts`, or `vitest.config.ts` with `projects`, depending on the vitest major pinned by the master plan):

```ts
// shared test options
{ restoreMocks: true, unstubEnvs: true, unstubGlobals: true, testTimeout: 10_000,
  setupFiles: ["@shyftlabs/continuum-test-utils/setup/load-env"], pool: "forks" }
// projects
unit:        include ["packages/*/test/unit/**/*.test.ts", "tests/cross/**/*.test.ts", "tests/docs/**/*.test.ts"]
integration: include ["packages/*/test/integration/**/*.test.ts"], singleFork, testTimeout 60_000
e2e:         include ["tests/e2e/**/*.test.ts"], singleFork, testTimeout 120_000, retry 0
conformance: include ["conformance/runners/ts/**/*.test.ts"]
playground:  include ["playground/*/test/**/*.test.ts"]   // never in the default `pnpm test`
```

Coverage: `@vitest/coverage-v8`, `include: ["packages/*/src/**"]`, `exclude` test-utils and playground. No threshold, as in Python (`fail_under = 0`). Report `text` + `html` (`coverage/`).

---

## 3. Test porting rules

### 3.1 Where each Python test goes

Rule: a test lives in the package that owns the code it mainly exercises, using the group ownership from plans 01–07. Tests that span three or more packages live in the private workspace package `tests/cross` (`@shyftlabs/continuum-tests-cross`). E2E lives in `tests/e2e` (`@shyftlabs/continuum-tests-e2e`). Doc-checking tests live in `tests/docs`.

| Python path | TS path |
|---|---|
| `tests/unit/agent/**` (workflows, approval, routing, executor) | `packages/agent/test/unit/**`, or wherever plan 02 puts workflows if it splits them out |
| `tests/unit/agent/trace/**` | `packages/trace/test/unit/**` |
| `tests/unit/llm/**` | `packages/llm/test/unit/**`. Headroom files go to `@shyftlabs/continuum-headroom` if plan 03 splits it out. |
| `tests/unit/memory/**` | `packages/memory/test/unit/**`; mem0-specific files go to `packages/memory-mem0/test/unit/**` |
| `tests/unit/observability/**` | `packages/observability/test/unit/**` |
| `tests/unit/security/**` | `packages/core/test/unit/security/**` (plan 03 owns security in core) |
| `tests/unit/system_one/**` | `packages/system-one/test/unit/**` |
| `tests/unit/temporal/**` | `packages/temporal/test/unit/**` |
| `tests/unit/tools/**` | `packages/tools/test/unit/**`; `test_tool_attention.py` → `packages/tool-attention/test/unit/` |
| `tests/integration/<x>.py` | `packages/<owner>/test/integration/<x>.test.ts`. The 4 infra-free "integration" files move to `test/unit/` but keep the word `adversarial`/`integration` in their names (§3.2). |
| `tests/e2e/<x>.py` | `tests/e2e/<x>.test.ts` |

Root `tests/unit/*.py` (65 files) to owners:

| Python file | Owner → TS file |
|---|---|
| `test_agent_runner_save_turn` | agent → `agent-runner-save-turn.test.ts` |
| `test_anthropic_temperature_dropback` | llm → `anthropic-temperature-dropback.test.ts` |
| `test_background_task_registry` | core → `background-task-registry.test.ts` |
| `test_cli`, `test_cli_minio_secret` | cli → `cli.test.ts`, `cli-minio-secret.test.ts` |
| `test_connector_langfuse`, `_redis`, `_temporal`, `_vector_store`, `test_connectors_skeleton`, `test_connectors_wiring` | connectors |
| `test_data_label_namespaced_tools`, `test_data_label_provenance` | agent (provenance spans agent/llm/memory/security/tools; the agent package is the integration point) |
| `test_decision_trace_data_label_gate` | trace |
| `test_docs_agent_imports`, `test_docs_session_examples`, `test_framer_component_in_sync` | `tests/docs/` (rewritten, §6.3) |
| `test_embedder_model_normalization` | memory |
| `test_eval_source_type_guard` | evaluation |
| `test_exceptions_session`, `test_session_client_background_memory`, `test_session_fallback_mode`, `test_session_health_metric`, `test_session_identity`, `test_session_lazy_fallback`, `test_session_midsession_fallback`, `test_session_ownership`, `test_session_probe_reason`, `test_shared_user_id_collision` | session |
| `test_handoff_context`, `test_handoff_lifecycle_integration`, `test_max_turns_partial_response`, `test_memory_service_scoping`, `test_message_builder_refactor`, `test_output_scanner_streaming`, `test_persist_state_default`, `test_run_context_new_fields`, `test_run_finalizer_refactor`, `test_runner_session_preflight`, `test_runner_user_id_sanitization`, `test_session_service_ownership`, `test_session_service_refactor`, `test_streaming_handoffs`, `test_streaming_pretaint_data_label`, `test_user_id_prompt_injection`, `test_workflow_transparency` | agent |
| `test_hitl_approver_authorization` | temporal |
| `test_issue01_agent_layer` | agent: split by class into the matching agent files, keeping the `issue01` prefix as a `describe` |
| `test_issue02_llm_session` | llm (session parts go to session) |
| `test_issue03_tools_infra` | tools (per plan 04: `TestContextVariableTypeValidation` → WP4) |
| `test_issue04_temporal_eval` | temporal + evaluation |
| `test_local_shop_resources` | tools (it imports the playground server; in TS it imports `playground/gateway-local-shop/src/server.ts` through a relative path; keep the file in tools) |
| `test_log_canary`, `test_whitespace_user_id_journey` | `tests/cross/` |
| `test_log_content_redaction`, `test_log_identity`, `test_security_policy`, `test_tl65_provider_default` | core |
| `test_memory_adversarial`, `test_memory_refactored` | memory |
| `test_mcp_client_integration` | tools |
| `test_openai_reasoning_params`, `test_untrusted_tool_content` | llm |
| `test_version` | each published package gets `version.test.ts` (§5.6) |

The 4 `test_issue*` files that Python CI excludes **are ported and gated**. TS CI installs the optional Temporal deps in the unit job, so the "needs the extra" reason does not apply.

### 3.2 Naming and layout

- File name: drop the `test_` prefix and change `_` to `-`: `test_tool_trust_store.py` → `tool-trust-store.test.ts`. Same directory depth below `test/<tier>/`.
- First line of every ported file:
  ```ts
  // Ported from tests/unit/tools/test_tool_trust_store.py @ continuum 2.1.0 (<python git sha>)
  ```
  The parity tool reads this header.
- `describe` title = the Python class name, verbatim (`"TestModeInference"`). `it` title = the Python function name, verbatim, including the `test_` prefix (`"test_localhost_is_local_docker"`). Module-level Python tests go directly under the file's top-level `describe(<python module name>)`. Verbatim names keep the parity map mechanical and keep the Python docstrings' meaning findable.
- Python docstrings are copied as `/** ... */` comments above the `it`. They hold the "why" (most tests in this suite document a finding), and losing them would lose the rationale.
- Parametrised tests: `it.each(cases)("test_coerce_recovers[%s]", ...)`, which reproduces the pytest node id `test_coerce_recovers[openai_clean_json]`.
- Fixture data from Python files (`PROVIDER_SHAPES`, `EXPECTED`, `COMPRESS_RESPONSE`, `CANARY`…) is copied byte for byte. When it is shared with the conformance suite (§4), it is moved to `conformance/fixtures/` and both suites load it.
- `snake_case` field names in assertions on wire dicts stay snake_case, because wire keys are snake_case (plan 01 convention). Assertions on TS objects use camelCase.
- Assertion messages are kept: `expect(x, "<python assertion message>").toBe(y)`.
- No test may assert on Python-only behaviour (`repr` of a class, `__dict__`, `inspect.signature`). Rewrite such tests to assert the TS contract and record the rewrite in `parity-exceptions.yaml` with `kind: rewritten`. Example: `unit/agent/test_message_builder_contract.py` uses `inspect.signature`; the TS version asserts the interface with `expectTypeOf`.
- `expectTypeOf` / `assertType` (vitest type tests, `*.test-d.ts`) are used where Python tests check exported names (`__all__`, `hasattr(module, name)`): a `public-api.test-d.ts` per package, plus a runtime `Object.keys(await import(pkg))` snapshot that is compared against the `__all__` list in plan 01 §1.2.

### 3.3 Semantics that change on the way across

| Python idiom | TS rule |
|---|---|
| `pytest.raises(X, match="re")` | `expect(() => f()).toThrow(X)` plus `toThrow(/re/)`. Async: `await expect(p).rejects.toThrow(...)`. Error classes come from the owning package, and `instanceof` must hold (plan 01 error hierarchy). |
| `pytest.approx(v, abs=)` | `toBeCloseTo(v, digits)`. For an absolute tolerance, `expect(Math.abs(a-b)).toBeLessThanOrEqual(tol)` |
| `time.sleep` in tests | `vi.useFakeTimers()` where code uses timers. Keep real `await sleep()` only in latency-budget tests, such as the System One contract. |
| `asyncio.gather` concurrency races (session adversarial C*) | `Promise.all` with real Redis. Keep iteration counts. |
| floats `1.0` in expected JSON | see plan 03 §16: JS prints `1`. Golden data avoids integral floats. Tests that assert `"1.0"` text are rewritten and listed in the exceptions. |
| `dict` ordering assertions | key order is asserted with `Object.keys(x)` / the `pyJsonDumps` output, never with `toEqual` (which ignores order) |
| `MagicMock` call assertions (`assert_called_once_with`) | `toHaveBeenCalledOnce()` plus `toHaveBeenCalledWith(...)` |
| `caplog.text` contains | `captureLogs().text().join("\n")` contains |
| `@pytest.fixture(autouse=True)` in a test file | `beforeEach` / `afterEach` at the file's top level |

### 3.4 Parity map: Python test → TS test

Tooling lives in `scripts/parity/`, run with `pnpm parity:*`:

1. `scripts/parity/collect-py.py`: runs against a pinned Python checkout (a git submodule or a CI checkout of `shyftlabs/continuum@v2.1.0`). It executes `pytest --collect-only -q -p no:cacheprovider tests playground/*/test_*.py` and writes `conformance/parity/python-nodes.json`, a list of node ids with the parametrised ids expanded. A CI job runs it; the output is committed, so the TS repo needs no Python locally.
2. `scripts/parity/collect-ts.ts`: runs `vitest list --json` (all projects, including playground), reads each file's `// Ported from` header, and builds the node ids `<python file>::<describe>::<it>`.
3. `conformance/parity/parity-exceptions.yaml`: entries `{ node: "<python node id or glob>", kind: dropped|merged|rewritten|py-only|pending, into?: "<ts node id>", reason: "...", owner: "<plan-WP>" }`. Seed entries:
   - `py-only`: `integration/test_llm/conftest` fixtures; `test_version.py::test_version_is_not_a_placeholder` (rewritten); `inspect.signature` tests; `fakeredis`-specific internals.
   - `dropped`: `slow` / `live_mcp` markers (not tests).
   - `pending`: every node until its owning WP lands.
4. `scripts/parity/check.ts` (`pnpm parity:check`):
   - Fails when a Python node has no TS node and no exception entry, when a `pending` entry's WP is marked done in `conformance/parity/wp-status.yaml`, or when a TS file lacks the header.
   - Prints a per-package table: python / ported / exceptions / %.
   - Emits `conformance/parity/parity-map.json` (`{ python: "...", ts: "...", status }`).
   - A CI job runs it on every PR. It is not a required check until the end of the port; then it becomes required.
5. When the Python SDK adds tests (a new Python release), re-running `collect-py` shows the new nodes as unmapped, which drives the TS backlog. The Python version is pinned in `conformance/parity/PYTHON_VERSION`.

### 3.5 Sharing recorded LLM fixtures between both suites

The Python suite has none today, so this is new and shared.

- **Format:** `conformance/cassettes/<suite>/<test-node-slug>.json`.
  ```jsonc
  {
    "schema": "continuum-cassette/1",
    "recorded_with": { "sdk": "python|ts", "version": "2.1.0", "at": "<iso>" },
    "interactions": [
      { "provider": "openai|anthropic|gemini|gateway|jev|openrouter|headroom",
        "request": { "method": "POST", "url": "https://api.openai.com/v1/chat/completions",
                     "headers": { "content-type": "application/json" },   // auth/cookie/x-api-key/anthropic-version stripped
                     "body": { ...parsed JSON... } },
        "match": { "on": ["method", "url", "body.model", "body.messages", "body.tools"] },
        "response": { "status": 200, "headers": { ... },
                      "body": { ... } | null,
                      "sse": ["data: {...}", "data: [DONE]"] | null } }
    ]
  }
  ```
- **Matching:** requests are matched on canonicalised JSON. Volatile fields are removed: `metadata.session_id`, `metadata.run_id`, `user`, `stream_options`, `x-request-id`, ids generated by the SDK. Matching is order-insensitive within one cassette, and each interaction is used once.
- **Python side:** new `tests/_cassettes.py` (Python repo; proposed upstream), using `respx`, which is already a dev dependency and unused, or `httpx.MockTransport` when the OpenAI/Anthropic SDK clients are built with an injected `http_client`. Gemini uses the OpenAI-compat endpoint (AGENTS.md), so one mechanism covers all three. Modes come from `CONTINUUM_CASSETTES=replay|record|off`: default `off` locally, `replay` in CI.
- **TS side:** `@shyftlabs/continuum-test-utils` `cassette(name)` returns a `fetch` implementation handed to provider SDK constructors (`new OpenAI({ fetch })`, `new Anthropic({ fetch })`), which plan 03 exposes as `LLMConfig.fetch` / a provider option. Record mode wraps the real `fetch`.
- **Who records:** the Python suite is the reference recorder. A cassette is valid for TS only when the TS request canonicalises to the same body. Plan 03's provider translation must produce identical request JSON, so a replay mismatch in TS is a real translation bug and the test fails with a body diff.
- **Scope:**
  - All 60 e2e tests and `integration/test_llm_client.py` get cassettes. They run in `replay` on every PR in both languages, and `record`/live nightly with secrets.
  - Live-only stays live: the memory tests (mem0 makes its own LLM and embedding calls; cassettes cover them only if plan 05's mem0 path takes an injected `fetch`, otherwise nightly), `test_system_one_live`, and Headroom sidecar runs.
- **Secrets:** a record-time scrubber removes auth headers and redacts any value that matches `sk-…`, `sk-ant-…`, `AIza…` or a `Bearer …` token. A CI check, `scripts/conformance/scan-cassettes.ts`, fails on any match. TruffleHog runs over the cassettes too.

---

## 4. Cross-language conformance suite

### 4.1 Purpose and location

Python and TS deployments must share state: the Redis sessions and traces that the same users touch, Temporal payloads when workers mix languages, tool pin files, Langfuse traces in one project, and System One answers. Plans 01–07 already list golden vectors per group, under `packages/*/test/golden` and `packages/core/test/fixtures/pycompat.json`. This suite is the **single shared home and runner** for every vector that both languages must agree on.

- Location: `conformance/` at the TS monorepo root (a private workspace package, `@shyftlabs/continuum-conformance`).
- The Python repo consumes it through a CI job that sparse-checks out `conformance/` at the tag in `tests/conformance/CONFORMANCE_REF`, and adds a small runner `tests/conformance/test_conformance.py` (proposed upstream PR).
- Per-group golden directories from plans 01–07 become **symlinks or re-exports** into `conformance/fixtures/<area>/`, so there is one copy.

```
conformance/
  VERSION                         # fixture-set semver
  schema/case.schema.json         # JSON Schema of a case file
  fixtures/
    pycompat/        repr.json, json-dumps.json, isoformat.json, float-str.json, fnmatch.json, casefold.json
    session/         identity-vectors.json, metadata/*.json, messages/*.jsonl, keys.json, migration/*.json
    trace/           decision-trace-v2/*.json, redacted/*.json, diff/*.json, override/*.json, keys.json
    run-state/       *.json
    events/          stream/<scenario>.json
    tools/           function-schema/*.json, llm-tool-defs/*.json, handoff-tool.json, think-tool.json,
                     headroom-retrieve-tool.json, digests/*.json, pins/*.json, arg-validation/*.json,
                     context-state/*.json, artifacts/*.json
    llm/             provider-requests/{openai,anthropic,gemini,gateway}/*.json, structured-output/*.json,
                     untrusted-content/*.json, token-counts/*.json, context-window/*.json
    security/        policy-decisions/*.json, secrets-guard/*.json, sanitization/*.json, log-id/*.json
    memory/          row-metadata/*.json, mem0-config/*.json, scopes/*.json
    observability/   langfuse-payloads/*.json, prometheus/*.txt, statsd/*.txt, redaction/*.json
    temporal/        workflow-input/*.json, activity-params/*.json, activity-result/*.json, approval/*.json
    system-one/      questions/*.json, normalisation/*.json, policy-resource/*.json
    cli/             managed-env/*.json, compose-argv/*.json, minio-secret/*.json
  cassettes/                      # §3.5
  parity/                         # §3.4
  generators/python/              # generate_<area>.py (Python is the reference)
  runners/ts/<area>.test.ts       # TS adapters (vitest project "conformance")
  runners/python/                 # mirrored into the Python repo by the sync job
  interop/                        # live cross-runtime scripts (§4.4)
```

### 4.2 Case file format

```jsonc
{
  "id": "session.metadata.unicode-user",
  "area": "session",
  "kind": "encode|decode|roundtrip|derive|evaluate|stream",
  "compare": "bytes|json-ordered|json|semantic|regex",
  "input": { ... },
  "expected": "<exact string>" | { ... },
  "generated_by": { "sdk": "python", "version": "2.1.0", "sha": "…" },
  "notes": "microsecond==0 omits the fraction"
}
```

The `compare` modes:

- `bytes`: exact string equality. Used for anything written to Redis, pin files, digests, HMACs, prompt text and Prometheus output.
- `json-ordered`: parse both sides and compare values **and** key order.
- `json`: order-insensitive.
- `semantic`: area-specific comparator. Example: JSON Schema equivalence for function-tool schemas, where pydantic's and zod's outputs legitimately differ (plan 03 §992: `title` keys and `$defs`).

### 4.3 What is covered (minimum set; each group's WP adds its own cases)

1. **Redis session format** (plan 05 §3.2):
   - keys `{prefix}:{session_id}:metadata` (STRING) and `:messages` (LIST, RPUSH order), with a TTL;
   - `SessionMetadata` key order `session_id, user_id, agent_id, conversation_id, created_at, last_accessed_at, message_count, custom`;
   - `SessionMessage` `{message, timestamp, metadata}` and `ChatMessage.to_dict` optional-key omission (`name`, `tool_calls` with provider extras, `tool_call_id`, `function_call`);
   - `isoformat` with and without microseconds;
   - session ids: the plaintext `u:{user}` and `c:{conv}:u:{user}` forms after whitespace normalisation, and the HMAC form `s_` + 32 hex characters;
   - legacy-to-hashed migration on first access;
   - malformed list entries are skipped (`"THIS IS NOT JSON {{{"`);
   - the sliding-window trim result for a given config.
2. **Trace format** (plan 02):
   - `DecisionTrace` schema v2 with every `StepKind`, parent links, span ids, branch absorb markers, planner plan marker, microsecond timestamps, non-ASCII content;
   - the redacted copy (`redaction_marker`);
   - `metrics()` output and `diff_traces` output;
   - `apply_override` results;
   - Redis key `orchestrator:trace:{run_id}` with its TTL.
3. **Events**: `stream/<scenario>.json` holds the input (agent spec plus a scripted provider transcript, i.e. a cassette with one interaction per turn) and the expected `AgentEvent` sequence `[{type, data}]` after normalisation (volatile `run_id`, `handoff_id`, `latency_ms` and timestamps become `"<id>"`, `"<ms>"`, `"<ts>"`). Scenarios:
   - plain answer (`RUN_START`, `AGENT_START`, `CONTENT_DELTA`…, `CONTENT_COMPLETE`, `AGENT_END`, `RUN_END`);
   - one tool call (`TOOL_CALL_START`/`END`);
   - tool error (`TOOL_CALL_ERROR`);
   - handoff success and failure (`HANDOFF_START`/`END`/`RETURN`);
   - max turns (partial response);
   - structured output on the final event as a dict;
   - memory retrieval and storage;
   - workflow step;
   - loop iteration;
   - run error (`RUN_ERROR` with `error_type`).

   Both SDKs drive the same scenario through their real `run_stream` with a fake provider built from the cassette.
4. **Tool schemas** (plan 04):
   - MCP `Tool` → LLM tool definition (namespaced `<server>__<tool>`, raw names under `namespace_tools=False`);
   - `handoff_to_<target>` tool schema;
   - think tool; Headroom retrieve tool;
   - `function_tool` schema from a signature vs a zod schema (`semantic`);
   - argument-validation verdicts (`required`, unknown keys, top-level `type`/`enum`, deliberately unenforced nested cases), including the exact `ToolArgumentError` messages;
   - `tool_digest` and pin files (`bytes`, including Unicode Tag characters, `0.5`, `1e-05`);
   - catalogue diff rendering;
   - `ToolContextState.to_dict` masking.
5. **LLM:**
   - provider request bodies from a fixed `ChatMessage` list plus tools plus `LLMConfig`, per provider (OpenAI, Anthropic with system hoisting and tool-result wrapping and the default `max_tokens` 4096, Gemini compat with `json_mode` dropped when tools are present, gateway metadata and `x-portkey-router-mode`);
   - structured-output coercion (`PROVIDER_SHAPES` from `test_provider_matrix_structured_output.py`, moved here);
   - untrusted-content fencing (`bytes`);
   - token counts (`js-tiktoken` vs `tiktoken`);
   - context-window truncation decisions.
6. **Security and logging:** PolicyStore decisions (fnmatch resources), weak-secret classification, user-id and conversation-id validation and sanitisation, `log_id` pseudonyms (`id#…` HMAC), the `log_content` rendered form.
7. **Memory:** `_data_labels` row metadata stamping, mem0 config block (`to_mem0_block`, with keys masked in `describe()`), scope-to-filter mapping.
8. **Observability:** the Langfuse ingestion payload shape for a trace, span and generation (metadata keys, usage fields); Prometheus and StatsD text for a fixed collector state; telemetry redaction.
9. **Temporal:** JSON of `WorkflowInput` (Agent/Parallel/Approval steps), `AgentActivityParams`, `AgentActivityResult` and `ApprovalDecision`, as they appear in Temporal payloads (JSON converter). This lets a Python workflow call a TS activity and the reverse, and lets the leadflow playground run with a mixed worker.
10. **System One:** question normalisation (labels copied, minimum label/level counts), distribution normalisation, the confidence pass-through, the policy resource string `system_one:<egress>:<backend>:<model>`.
11. **CLI:** managed `.env` block text per profile, the compose argv per command and profile, the MinIO secret-bootstrap messages.
12. **pycompat:** `repr`, `json.dumps` (with and without `ensure_ascii`, `sort_keys`, `default=str`), `isoformat`, float `str`, `fnmatch.translate`, `casefold` (plan 03 / 07).

### 4.4 Runners and CI

- **Static, TS:** `conformance/runners/ts/<area>.test.ts` loads every case of an area and calls an adapter. Example:
  ```ts
  session: { encodeMetadata: (input) => pyJsonDumps(SessionMetadata.fromDict(input).toDict()) }
  ```
  It then compares by mode. Runs on Node 22, Node 24, Bun and Deno.
- **Static, Python:** `tests/conformance/test_conformance.py` does the same with Python adapters. It runs on 3.13.
- **Drift:** the `conformance-drift` job checks out the Python SDK at `PYTHON_VERSION`, runs `conformance/generators/python/*.py` into a temp dir and runs `git diff --exit-code` against `conformance/fixtures`. When Python changes a format, this job turns red and forces a decision: update the fixtures and the TS code, or treat it as a Python regression.
- **Live interop** (`conformance/interop/`, nightly plus on PRs that touch session, trace, tools, temporal or llm-provider code), with service containers `redis:7` and `temporalio/auto-setup`:
  1. `py-write.py` writes sessions (plain and hashed ids, tool-call messages), traces, a run state and pin files;
  2. `ts-verify.ts` reads them back through the TS SDK and asserts deep equality with the expected objects;
  3. `ts-write.ts` writes the same set;
  4. `py-verify.py` reads it;
  5. a Temporal mixed run: a Python `AgentWorkflow` on one task queue calls a TS activity worker (and the reverse) with a fake-provider agent, and the result equals the fixture.
- **Ownership:** a PR that changes a wire format must update the fixture and the generator **and** pass both runners. `conformance/VERSION` follows semver: a breaking format change bumps MAJOR, and the TS packages must then also bump MAJOR (changeset check in §5.6).

---

## 5. Repo and tooling plan (TS monorepo)

### 5.1 Conventions found in the Python repo, and how they map

| Python repo convention (where found) | TS monorepo equivalent |
|---|---|
| Python 3.13 only (`requires-python>=3.13`, AGENTS.md) | Node ≥22 (`engines.node: ">=22.12"`; native `require(esm)` and type stripping from 22.18 are used by scripts), plus Bun ≥1.2 and Deno ≥2.1 tested in CI |
| one distribution `shyftlabs-continuum`, import `continuum` | npm scope `@shyftlabs/continuum-*` (per siblings), plus the umbrella `shyftlabs-continuum` (`packages/continuum`), which re-exports what `continuum/__init__.py` re-exports, including the alias `AgentMemoryScope` |
| extras `[temporal]`, `[eval]`, `[embeddings]`, `[laya]`, `[laya-mlx]`, `[headroom-local]`, `[headroom-local-ml]`, `[cohere]` | optional **peer dependencies** (`peerDependenciesMeta.optional`) on the owning package, or separate packages (`@shyftlabs/continuum-temporal`, `@shyftlabs/continuum-evaluation`, `@shyftlabs/continuum-laya-onnx`…), as decided by plans 03–07. Same names in docs, e.g. "install the temporal extra" becomes `pnpm add @shyftlabs/continuum-temporal @temporalio/client @temporalio/worker`. |
| `src/` layout, `py.typed` | `packages/<p>/src/**` → `dist/**` with `.d.ts` |
| `ruff` lint+format, line length 100, rules E,W,F,I,B,C4,UP,G004; per-file ignores | **Biome 2** (one tool for lint and format, as ruff is): `lineWidth: 100`, `indentStyle: space`, `indentWidth: 2`, `quoteStyle: double`, organise imports on (the ruff `I` equivalent), the `recommended` rules plus `noFloatingPromises` (nursery or the matching Biome rule), `noExplicitAny: warn`, `useImportType`. The G004 equivalent ("no f-string in logging") is a Biome GritQL plugin, `tools/biome/no-template-in-log.grit`, that matches `$logger.$level(\`…${…}…\`)` on the continuum logger facade. Fallback if the plugin API is unstable at the pinned Biome version: the AST scan test `tests/lint/logging-calls.test.ts` using the TS compiler API, the same idea as Python's "no logger argument may be sliced (tested)". Overrides: `playground/**` allows template-literal logs (mirrors `"playground/**" = ["E402","G004"]`); `**/test/**` relaxes `noNonNullAssertion`. |
| `mypy src/continuum` (`warn_return_any`, `disallow_untyped_defs=false`) | `tsc -b` with `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: false` (Python Optional semantics are kept by explicit `\| undefined`), `verbatimModuleSyntax: true`, `isolatedDeclarations: true` on library packages (fast dts; forces explicit public types, i.e. "typed interfaces for all public APIs" from CLAUDE.md), `module/moduleResolution: "NodeNext"`, `target: "ES2023"`, `lib: ["ES2023"]` (no DOM in library packages; edge-safe). |
| `.pre-commit-config.yaml` (pre-commit-hooks v5 + ruff on commit, mypy on push) | **Keep the pre-commit framework**, which is language-agnostic, so the same habit and file carry over. The same `pre-commit-hooks` list (trailing whitespace, end-of-file, check-yaml/toml/json, merge conflict, case conflict, detect-private-key, large files `--maxkb=2048`, mixed line endings `--fix=lf`), plus local hooks `biome check --write --no-errors-on-unmatched` on commit and `pnpm -w typecheck` on pre-push. No husky or lefthook. |
| `.editorconfig` | the same file, plus `[*.{ts,tsx,js,mjs,cjs,json,jsonc}] indent_size = 2`, `max_line_length = 100` |
| `pytest` (`asyncio_mode=auto`) | `vitest` (§2), with projects unit/integration/e2e/conformance/playground |
| version in `pyproject.toml` only; `__version__` from metadata (`docs/versioning.md`, `test_version.py`) | version in each `package.json` only; `VERSION` is exported from each package's `src/version.ts`, **generated at build** by tsup `define: { __CONTINUUM_VERSION__: JSON.stringify(pkg.version) }`. Never hardcoded. `version.test.ts` asserts `VERSION === pkg.version` against the built dist (§5.6). |
| Keep a Changelog + SemVer (`CHANGELOG.md` sections Security/Added/Changed/Fixed/Known limits/Deprecated/Removed) | changesets (§5.6) plus a root `CHANGELOG.md` kept in Keep a Changelog form |
| GitHub release → PyPI Trusted Publishing (OIDC), tag must equal the version | GitHub release → npm **trusted publishing** (OIDC, `id-token: write`, `npm publish --provenance`), tag `vX.Y.Z` must equal the fixed version (§5.7) |
| branch model `main` ← `dev` ← `feat/*`, `fix/*`, `chore/*`; squash merge; linear history; DCO sign-off; Conventional Commits; required checks `Lint`, `Tests (3.13)` | identical branch model, DCO and Conventional Commits. Required checks: `Lint`, `Typecheck`, `Tests (Node 22)`, `Tests (Node 24)`, `Build & package`, `Conformance` |
| PR checklist (`pytest`, `ruff check`, `mypy`, docs updated, CHANGELOG under Unreleased, sign-off, Conventional Commit title) | `pnpm test`, `pnpm lint`, `pnpm typecheck`, docs updated, **a changeset added** (`pnpm changeset`) when user-facing, sign-off, Conventional Commit title. Copy `pull_request_template.md` with these lines. |
| CODEOWNERS, ISSUE_TEMPLATE (`bug.yml`, `feature.yml`, `question.yml`, `config.yml`), area labels (`area:agents`, `area:workflows`, `area:memory`, `area:session`, `area:tools-mcp`, `area:llm`, `area:temporal`, `area:observability`, `area:streaming`, `area:evaluation`, `area:cli`) | copied. Bug template: Python version → Node/Bun/Deno version and runtime field. One label added: `area:runtime-compat` (Node vs Bun vs Deno vs edge). |
| `security-scan.yml` (TruffleHog pinned by SHA, `--exclude-detectors=Lob`) | copied verbatim. The Lob exclusion stays harmless; verbatim TS test names like `test_forged_closing_tag_cannot_break_out` will trigger it the same way. |
| SECURITY.md, CODE_OF_CONDUCT.md, MAINTAINERS.md, LICENSE (Apache-2.0), NOTICE | copied. Every package's `package.json` has `"license": "Apache-2.0"`, and `files` includes `LICENSE` and `NOTICE`. |
| CLAUDE.md (RuFlo boilerplate plus Build & Test plus Security rules), AGENTS.md (knowledge pack), `.cursor/rules/continuum.mdc`, `.claude/skills/continuum-*` (16 skills), `.mcp.json` (claude-flow) | AGENTS.md, the Cursor rule and the 16 continuum skills are rewritten for TS (§6). CLAUDE.md: carry over only the sections that are project facts (file organisation, "keep files under 500 lines", "typed interfaces for public APIs", "input validation at boundaries", Build & Test with pnpm, Security rules). The RuFlo/claude-flow swarm sections, `.claude/helpers`, `.claude/agents`, `.claude/commands` and `.mcp.json` are tool scaffolding regenerated by `ruflo init` if wanted, not product files; they are not ported. |
| no Makefile; commands in docs | root `package.json` scripts (§8.3) are the task runner |

### 5.2 Layout

```
continuum-ts/
  package.json                 # private; "packageManager": "pnpm@<pinned 9.x/10.x>"; scripts (§8.3)
  pnpm-workspace.yaml          # packages/*, tests/*, conformance, playground/*, playground/frontend/*, docs
  tsconfig.base.json           # shared strict options (§5.1)
  tsconfig.json                # solution file: references every packages/* (tsc -b)
  biome.json  tools/biome/*.grit
  vitest.workspace.ts          # (or vitest.config.ts projects)
  typedoc.json
  .changeset/config.json  .changeset/README.md
  .pre-commit-config.yaml  .editorconfig  .gitignore  .npmrc  .nvmrc (22)
  .env.template                # byte copy of Python's (same env names: settings parity)
  docker-compose.yml -> packages/cli/assets/docker-compose.yml      # symlink, as in Python
  temporal -> packages/cli/assets/temporal                           # symlink, as in Python
  packages/
    core/ llm/ agent/ trace/ tools/ tool-attention/ connectors/ session/ memory/ memory-mem0/
    observability/ system-one/ temporal/ evaluation/ runtime/ cli/ continuum/ test-utils/
    (final list = master plan; e.g. session-redis, headroom, laya-onnx, llm-openai/-anthropic if split)
  tests/cross/  tests/e2e/  tests/docs/  tests/lint/  tests/runtime-smoke/
  conformance/                 # §4
  playground/<app>/            # §7
  playground/frontend/{commerce-chat,assortment}/
  docs/                        # §6
  scripts/                     # §8
  .github/workflows/{ci.yml,nightly.yml,release.yml,security-scan.yml,docs.yml}
  .github/{CODEOWNERS,pull_request_template.md,ISSUE_TEMPLATE/*}
  AGENTS.md CLAUDE.md CONTRIBUTING.md CHANGELOG.md README.md SECURITY.md CODE_OF_CONDUCT.md MAINTAINERS.md LICENSE NOTICE
  .cursor/rules/continuum.mdc  .claude/skills/continuum-*/SKILL.md
```

### 5.3 Package build (tsup, ESM + CJS)

The per-package `package.json` template:

```jsonc
{
  "name": "@shyftlabs/continuum-<p>", "version": "0.0.0", "type": "module", "license": "Apache-2.0",
  "sideEffects": false, "engines": { "node": ">=22.12" },
  "exports": {
    ".": { "import": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
           "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" } },
    "./<subpath>": { ... same shape ... },          // e.g. @shyftlabs/continuum-system-one/testing, @shyftlabs/continuum-llm/tokenizer
    "./package.json": "./package.json"
  },
  "main": "./dist/index.cjs", "module": "./dist/index.js", "types": "./dist/index.d.ts",
  "files": ["dist", "assets", "LICENSE", "NOTICE", "README.md"],
  "scripts": { "build": "tsup", "typecheck": "tsc -p tsconfig.json --noEmit", "test": "vitest run --project unit --dir test" },
  "publishConfig": { "access": "public", "provenance": true }
}
```

- `tsup.config.ts` comes from a shared preset (`tools/tsup.preset.ts`):
  - `entry` from the exports map, `format: ["esm","cjs"]`, `dts: true` (emits `.d.ts` and `.d.cts`), `sourcemap: true`, `clean: true`, `target: "node22"`, `platform: "neutral"` for edge-safe packages (core, llm, trace, tools, system-one) and `"node"` for cli, connectors and temporal;
  - `splitting: true` for ESM; `treeshake: true`; `external`: all dependencies and peers;
  - `define` for `__CONTINUUM_VERSION__`.
- `tsc -b` is used **only** for type-checking and project references (`composite: true`, `emitDeclarationOnly` off). tsup owns the emitted files.
- CJS notes:
  - top-level `await` is forbidden in library `src/` (it breaks CJS), enforced by a Biome rule or a grep in `tests/lint`;
  - `import.meta.url` asset resolution (cli assets) gets a CJS shim through tsup `shims: true`.
- Package checks in CI (`Build & package` job):
  - `publint --strict`;
  - `@arethetypeswrong/cli --pack` (no "FalseCJS"/"FalseESM");
  - `npm pack --dry-run`, asserting that `packages/cli` contains `assets/docker-compose.yml` and `assets/temporal/dynamicconfig/development-sql.yaml` (port of the `test_cli.py` bundling tests);
  - an ESM import smoke and a CJS `require` smoke per package in `tests/runtime-smoke`.
- Bun and Deno consume the npm ESM build. JSR publishing is optional, decided in §9.

### 5.4 Testing tools

`vitest` (pinned major per master plan), `@vitest/coverage-v8`, `ioredis-mock` (dev), `fast-check` (property tests, already chosen by plan 03), `expectTypeOf` (built in). No `jest` and no `msw`, because `fetch` injection covers HTTP mocking (§2).

### 5.5 Lint, format and type-check commands

- `pnpm lint` = `biome ci .` (lint plus format check, the counterpart of `ruff check` + `ruff format --check`).
- `pnpm format` = `biome check --write .`.
- `pnpm typecheck` = `tsc -b`.
- `pnpm lint:all` = `pre-commit run --all-files`.

### 5.6 Versioning (changesets)

- `.changeset/config.json`: `"fixed": [["@shyftlabs/continuum-*"]]` so every published package carries **one version**, mirroring Python's single version. Also `"access": "public"`, `"baseBranch": "dev"`, `"ignore": ["@shyftlabs/continuum-test-utils", "@shyftlabs/continuum-tests-*", "@shyftlabs/continuum-conformance", "@shyftlabs/continuum-playground-*", "@shyftlabs/continuum-docs"]`, `"updateInternalDependencies": "patch"`.
- Version line:
  - TS starts in changesets **pre mode** (`pnpm changeset pre enter alpha`) at `2.1.0-alpha.N` while the port is incomplete;
  - it exits pre mode at `2.1.0` when parity with Python 2.1.0 is reached (the parity check is green and the conformance drift job is green);
  - after that, TS versions track **features**, not Python's numbers. A Python release with new features is tracked by a parity issue; when the TS port of those features ships, it is a MINOR bump.
  - The README states which Python version a TS version is wire-compatible with (from `conformance/VERSION`).
- Change types map to SemVer exactly as `CONTRIBUTING.md` says: feature → MINOR, fix → PATCH, breaking → MAJOR. The Python docs note that "0.x minors may break" no longer applies (2.x).
- Changelog:
  - `@changesets/cli` writes per-package `CHANGELOG.md`;
  - the root `CHANGELOG.md` keeps the Python **Keep a Changelog** layout. A changeset summary starts with a section tag (`[Security]`, `[Added]`, `[Changed]`, `[Fixed]`, `[Deprecated]`, `[Removed]`, `[Known limits]`), and `scripts/release/aggregate-changelog.ts` (run in the "Version Packages" PR) groups the release's changesets under `## [x.y.z] — YYYY-MM-DD` in the root file;
  - **BREAKING:** entries carry the prefix, as in Python's 2.1.0 notes.
- `version.test.ts` per package (port of `test_version.py`):
  - asserts `VERSION === JSON.parse(readFileSync(pkg)).version` on the **built** dist;
  - asserts `VERSION !== "0.0.0"` (the placeholder check), which runs in the release job after `changeset version`;
  - a lint check fails on any string literal that looks like a version in `src/` (`/\b\d+\.\d+\.\d+\b/` outside `version.ts`), the same intent as the 0.2.1 bug guard.

### 5.7 Release workflow (`.github/workflows/release.yml`)

- Trigger: `release: published` plus `workflow_dispatch`. Permissions: `contents: read`.
- Job `build`:
  1. checkout;
  2. pnpm setup and Node 22;
  3. `pnpm install --frozen-lockfile`;
  4. **verify the tag**: `TAG=${GITHUB_REF_NAME#v}`; every non-private package version must equal `TAG`, otherwise `::error::` and exit 1 (port of the pyproject check);
  5. `pnpm build`;
  6. `pnpm -r exec publint --strict` and `attw --pack`;
  7. `pnpm -r pack --pack-destination dist/`;
  8. upload the artifact.
- Job `publish`:
  - `needs: build`, `environment: npm` (optional required reviewers, mirrors `pypi`), `permissions: id-token: write`;
  - download the artifact, then `npm publish dist/*.tgz --provenance --access public` through **npm trusted publishing** (no stored token; one-time setup per package on npmjs.com: repo `purav-shyftlabs/continuum-js`, workflow `release.yml`, environment `npm`).
- npm versions are immutable, the same rule as PyPI: never reuse a number.
- Flow: changesets' `changesets/action` opens the "Version Packages" PR on `dev`. A maintainer merges `dev` → `main` through a release PR, tags `vX.Y.Z` and publishes the GitHub Release, which triggers the publish.

### 5.8 CI matrix (`.github/workflows/ci.yml`, plus `nightly.yml`)

Triggers: push to `main`/`dev`; PRs to `main`/`dev`. Concurrency `ci-${{ github.ref }}`, cancel in progress. Permissions `contents: read`.

| Job (check name) | Runs on | What it does |
|---|---|---|
| `Lint` | ubuntu, Node 22 | `pnpm lint`; `pre-commit run --all-files --show-diff-on-failure` (hygiene hooks) |
| `Typecheck` | Node 22 | `pnpm typecheck` |
| `Tests (Node 22)`, `Tests (Node 24)` | matrix `node: [22, 24]` | `pnpm build && pnpm vitest run --project unit --project conformance` (unit includes cross, docs and lint tests; e2e runs in cassette **replay** mode, `--project e2e` with `CONTINUUM_CASSETTES=replay`, no secrets) |
| `Tests (Bun)` | `oven-sh/setup-bun` pinned | `bun install --frozen-lockfile`; `bunx --bun vitest run --project unit`; `bun tests/runtime-smoke/run.ts`. Not required until it is stable, then required. |
| `Tests (Deno)` | `denoland/setup-deno` 2.x pinned | `deno run -A --env-file npm:vitest run --project unit` (Deno 2 npm compat); `deno run -A tests/runtime-smoke/run.ts` |
| `Build & package` | Node 22 | `pnpm build`, publint, attw, pack assertions, ESM and CJS smoke on Node 22 |
| `Conformance` | Node 22 + Python 3.13 | TS static runners; checks out Python `shyftlabs/continuum@<PYTHON_VERSION>` and runs the Python static runner on the same fixtures; `conformance-drift` (generators + `git diff --exit-code`); cassette secret scan |
| `Interop` | ubuntu + `services: redis:7` (+ Temporal on nightly) | §4.4 live cross-runtime round trips. On PRs, only when paths match `packages/{session,trace,tools,temporal,llm}/**` or `conformance/**`. |
| `Integration` | ubuntu; `docker compose -f packages/cli/assets/docker-compose.yml --profile minimal up -d --wait` (redis-sdk + qdrant) plus `tls-test` (after `gen_certs.sh`) | `pnpm vitest run --project integration` (memory tests skip without `OPENAI_API_KEY`, as in Python). Required for `dev` → `main` release PRs; optional on feature PRs. |
| `Parity` | Node 22 | `pnpm parity:check`. Informational until port end, then required. |
| `Docs` | Node 22 | `pnpm docs:check` (snippet type-check, §6.3), `pnpm docs:api` (typedoc, `--treatValidationWarningsAsErrors`), link check |
| `DCO` | app/action | sign-off check |
| `security-scan.yml` | PRs | TruffleHog (verbatim) |

`nightly.yml` (cron, with secrets):

- `e2e-live`: `CONTINUUM_CASSETTES=record`; diffs new cassettes against the committed ones and opens a PR when providers changed shape.
- `integration-full`: `continuum up full` (Langfuse, Temporal, Milvus). Runs the integration project, including Milvus and the memory adversarial tests, and the temporal live tests.
- `system-one-live`: with `TYPESAFE_API_KEY` and `OPENROUTER_API_KEY`; `SYSTEM_ONE_LIVE_LOCAL=1` on a large runner.
- Interop with Temporal.

### 5.9 docker-compose for redis, qdrant, milvus, temporal and langfuse

- **Single source:** `packages/cli/assets/docker-compose.yml` and `packages/cli/assets/temporal/dynamicconfig/development-sql.yaml` are **byte copies** of the Python `src/continuum/infra/*` files (plan 04 WP7). The root symlinks `docker-compose.yml` and `temporal` mirror the Python repo.
- Profiles are unchanged:
  - `minimal`: redis-sdk :6380 + qdrant :6333/:6334;
  - `standard`: minimal plus langfuse-web :3000, langfuse-worker :3030, clickhouse :8123/:9000, minio :9090/:9091, postgres :5433, redis (Langfuse) :6382;
  - `full`: standard plus postgres-temporal :5434, temporal :7233, temporal-ui :8233, milvus-etcd, milvus :19530;
  - `tls-test`: redis-sdk-tls :6381.

  Images and versions are pinned exactly as in Python: `langfuse:3`, `clickhouse-server:26.6.2.81`, `redis:7`, `postgres:${POSTGRES_VERSION:-17}`, `temporalio/auto-setup:1.29.3`, `temporalio/ui:2.52.1`, `qdrant:v1.18.3`, `etcd:v3.5.18`, `milvus:v2.6.20`. The network is `orchestrator-network`, and the container names `orchestrator-*` are kept. A TS and a Python developer on the same machine therefore share **one** stack (project name `continuum`). That is the intended behaviour, since they share data too.
- **One deliberate difference:** the `redis-sdk-tls` volume `../../../tests/integration/redis_tls/certs:/certs:ro` resolves from `src/continuum/infra/` to `<repo>/tests/...` in Python. From `packages/cli/assets/`, the same relative path would escape the repo. The TS copy uses `../../session/test/integration/redis_tls/certs:/certs:ro`.
  - `scripts/sync-infra.ts --check` verifies that the TS assets equal the Python files except for that single line. It runs in the `Conformance` job against the pinned Python checkout.
  - The port of `test_cli_compose.py` asserts the service sets per profile with `docker compose config` (the `EXPECTED` dict is copied verbatim).
- The `MINIO_ROOT_PASSWORD` requirement, CHANGEME placeholders and loopback-only bindings are unchanged. `continuum up` (TS CLI) auto-generates the MinIO secret into `.env` exactly as Python does (fixtures in `conformance/fixtures/cli/`).
- Developers start infra with `pnpm infra:up [minimal|standard|full]` (= `continuum up`), `pnpm infra:down`, `pnpm infra:status`.

### 5.10 typedoc

- `typedoc.json`: `entryPointStrategy: "packages"`, entry points `packages/*` (excluding test-utils), `out: "docs-site/api"`, `excludePrivate`, `excludeInternal`, `includeVersion`, `readme: "docs/README.md"`, `validation: { notExported: true, invalidLink: true }`, `treatValidationWarningsAsErrors: true`.
- Plugins: none by default. `typedoc-plugin-markdown` is used only if the docs site needs Markdown API pages (§6.2).
- `docs.yml` publishes `docs-site/` (typedoc HTML plus the ported `docs/index.html`) to GitHub Pages on release.
- Every public symbol needs a TSDoc comment. Python docstrings are the source text and are carried over in each group's port.

---

## 6. Docs plan: every Python doc file → TS doc page

### 6.1 Rules for every page

- Keep the same file names and section numbering (`## 1 · Quick start` …), so cross-links like `docs/tools.md §6.5` stay valid in both repos.
- Code blocks become `ts`.
- Carry-over rules:
  - Python names → TS names using the snake→camel map from plans 01–07. Wire keys stay snake_case.
  - `asyncio.run(main())` → top-level `await` in ESM examples.
  - `pip install -e ".[x]"` → `pnpm add @shyftlabs/continuum-... <peer deps>`.
  - pydantic → zod (`output_schema=MyModel` becomes `outputSchema: MySchema`).
  - `contextvars` → AsyncLocalStorage, explained once in core.md.
  - Python-only APIs (`*_sync` mirrors, dataclass `replace`, `@observe` decorator syntax) carry a "TS difference" callout naming the replacement chosen by the owning plan.
- Every page keeps its **Gotchas** section. Python-only gotchas are replaced by their TS counterparts, for example "Hooks are sync. Async hooks are not awaited." becomes whatever plan 01 decided.
- Every `ts` code block must type-check (§6.3).

### 6.2 File-by-file mapping

| Python file (lines) | Covers | TS page | Port notes | Effort |
|---|---|---|---|---|
| `README.md` (root) | Features, quick start, configuring, components, docs links, examples, contributing, license; logo `<picture>` with GitHub raw URLs | `README.md` (root), plus a short `README.md` per package (install + 10-line example + link) | npm/pnpm/bun/deno install lines; runtime support matrix; a "wire-compatible with Python continuum x.y" badge line; same logo URLs | M |
| `docs/README.md` (120) | Doc index, reading order, module index, conventions, runnable apps table, AI-assistant files, stale-reference list | `docs/README.md` | Module table → packages. Conventions: async-first (Promises), direct provider SDKs (`openai`, `@anthropic-ai/sdk`, Gemini via the OpenAI compat endpoint), prefix routing unchanged, the three ids. **Fix the stale playground table**: it lists `sdk_feature_test`, `memory-modes-demo`, `commerce-chat`, `fetch-agent`, `assortment`, which do not exist. Replace it with the 7 real apps from §7. Keep the stale-API list and translate it. | S |
| `docs/GUIDE.md` (279) | Developer guide: BaseAgent defaults, `session_history_turns`, must create a session before `run()` (bind identity), how `session_id` is computed, `conversation_id`, workflow session saving and final response, built-ins vs build-your-own, mem0 store control and management | `docs/GUIDE.md` | Session-id derivation text must match conformance `session/identity`. Code examples are type-checked. | M |
| `docs/agent.md` (974) | Quick start, BaseAgent, AgentRunner, config dataclasses, security posture, types, 9 workflow agents, handoffs, state persistence, exception hierarchy, hooks, patterns, gotchas | `docs/agent.md` | Largest page. Every import shown is checked by `tests/docs/agent-imports.test.ts` (port of `test_docs_agent_imports.py`, which regex-parses `from continuum… import …`; TS parses `import {…} from "@shyftlabs/continuum-…"`, requires >10 matches, and checks each name exists in the module namespace). The workflow factories must be exported from `@shyftlabs/continuum-agent` (the 2.1.0 fix). | L |
| `docs/connectors.md` (303) | BaseConnector, connection modes (local-docker/cloud/custom/disabled), built-ins (redis, vector store, temporal, langfuse), registry, adding a service, gotchas | `docs/connectors.md` | Redis section: ioredis options instead of redis-py pool kwargs (SSLConnection → `tls: {}`) | M |
| `docs/core.md` (382) | Container DI, OrchestratorLifecycle, health checks, execution context, protocols, Settings and env, exception model, patterns, gotchas | `docs/core.md` | Protocols → TS interfaces. Settings: the zod schema and the same env names. "pydantic-settings reads on import; restart the shell" becomes the plan-06 load semantics. | M |
| `docs/features.md` (246) | Complete feature reference by area plus a source map | `docs/features.md` | The source map points at `packages/*/src` paths. Add a "Runtime support" column (Node/Bun/Deno/edge) per feature. | M |
| `docs/installation.md` (479) | Prerequisites (Python 3.13), install paths, the package, env vars, verifying, troubleshooting | `docs/installation.md` | Prerequisites: Node ≥22 / Bun / Deno, Docker. Install paths: npm, pnpm, bun, deno `npm:`. The env var table is identical (same `.env.template`). Verifying: `continuum status` and `pnpm health` (§8). Troubleshooting adds ESM/CJS, Deno permissions and edge runtimes. | L |
| `docs/llm.md` (542) | Provider routing, LLMClient, LLMConfig, types, structured outputs, context window, tracing and callbacks, exceptions, examples, gotchas | `docs/llm.md` | Structured outputs with zod. Tokenizer: `js-tiktoken`, lazy entry `@shyftlabs/continuum-llm/tokenizer`. Provider quirks table (Anthropic max_tokens 4096, Gemini tools vs JSON mode) carried over. | L |
| `docs/memory.md` (461) | MemoryClient, MemoryConfig, scopes, types, intelligent memory, providers, exceptions, patterns, gotchas | `docs/memory.md` | The mem0 path as decided by plan 05 (TS mem0 or a sidecar); state the OpenAI-key-by-default gotcha unchanged | L |
| `docs/observability.md` (439) | ObservabilityConfig, TracingManager/Trace/Span/GenerationSpan, decorators, async-safe trace context, metrics, health, error reporting, providers, patterns, gotchas | `docs/observability.md` | Decorators → higher-order wrappers (plan 06); contextvars → AsyncLocalStorage | L |
| `docs/session.md` (515) | SessionClient, SessionConfig, types, long-term memory cascade, providers, exceptions, patterns, gotchas, lazy init and in-memory fallback, session ownership | `docs/session.md` | Examples are verified by `tests/docs/session-examples.test.ts` (port of `test_docs_session_examples.py`, 17 tests: run the doc's examples against `ioredis-mock`). Add an "Interop with Python" box: same keys, same JSON, the same `SESSION_ID_SECRET` makes the same ids. | L |
| `docs/system-one.md` (762) | Getting started, backends (jev, openrouter, laya, laya-mlx, local), `classify()`, answers and confidence, the 4 seams, security, settings, examples, adding a backend (entry points, SystemOneContract) | `docs/system-one.md` | Backend availability per runtime (plan 07: Laya via ONNX, MLX not available in TS); "adding a backend" uses registration plus `@shyftlabs/continuum-system-one/testing` instead of entry points | L |
| `docs/tools.md` (1303) | MCP server classes, ToolExecutor, tool context capture and inject, filtering, run artifacts, server trust (6.4), namespacing (6.5), tool approval (6.6), MCPUtil, exceptions, patterns, gotchas | `docs/tools.md` | `@modelcontextprotocol/sdk` transports; the `function_tool` decorator → `functionTool({ name, description, schema: z.object(...) }, fn)` (plan 04). Pin-file and digest byte compatibility called out. | XL |
| `docs/versioning.md` (147) | Single source of truth, `__version__` from metadata, automated and manual release, gotchas (pip cache, CDN lag, immutability), scheme | `docs/versioning.md` | Rewritten for §5.6–5.7: fixed changesets, the generated `VERSION`, npm trusted publishing, the manual fallback (`pnpm -r publish`), gotchas (npm CDN lag, `npm view` cache, immutability, dist-tags `alpha`/`latest`) | M |
| `docs/temporal/getting-started.md` (205) | Install the extra, start services, configure, mental model, hello workflow, WorkflowInput anatomy, production outline | `docs/temporal/getting-started.md` | TS SDK specifics: workflows are bundled separately (`workflowsPath`), deterministic sandbox, worker vs client packages | M |
| `docs/temporal/workflow-patterns.md` (292) | AgentWorkflow, Sequential/Parallel/Loop workflows, activity params and result, notifications, tips | same path | Payload JSON is identical (conformance `temporal/*`); note mixed-language workers | M |
| `docs/temporal/custom-agents.md` (178) | Register agents, AgentRegistry API, shared services, workflow agents in Temporal, inside `run_agent_activity`, `AgentNotRegisteredError`, patterns | same path | Registry in the worker process | S |
| `docs/temporal/custom-workflows.md` (255) | Custom workflow and activity, determinism rules, signals and queries, patterns, common errors | same path | Determinism rules rewritten for the TS sandbox (no `Date.now`, use `workflow.sleep`, no Node APIs in workflow code) | M |
| `docs/temporal/human-in-loop.md` (312) | Approval flow, notifications, HumanInLoopManager, end-to-end example, behaviour reference, auto-approval, exceptions, tips, ad-hoc tool approvals | same path | Unchanged semantics | M |
| `docs/temporal/docker.md` (108) | Services, configuration, operations, health check, troubleshooting | same path | Same compose; commands via `continuum up full` | S |
| `docs/update-docs/memory-issue-analysis.md` (436) | Historical analysis of memory control and issues | **not ported** | Historical engineering notes about the Python code. `docs/README.md` links to the Python repo copy. | — |
| `docs/update-docs/update-tool-attention-2026-05-05.md` (133) | Historical tool-attention implementation notes | **not ported** | as above | — |
| `docs/update-docs/update_orla_2026-05-01.md` (354) | Historical Orla integration notes | **not ported** | as above | — |
| `docs/update-docs/update_overview.md` (928) | Historical branch comparison `main` vs `tomli-dev` | **not ported** | as above | — |
| `docs/index.html` (4694) | Single-page marketing and docs site. Sections: home, framework, components, run, build, examples, integrations, provenance, research, smart, community. Inline CSS and JS (`showSection`, `scrollToAnchor`, `copyCode`). Assets: `assets/logo.jpeg`, `shyftlabs-logo.svg`. | `docs/index.html` | Copy the page. Replace Python snippets and install commands with TS. Keep the structure and JS. Add a Python/TypeScript tab toggle on code blocks only if the master plan wants one site for both SDKs (decision §9). | L |
| `docs/framer/ContinuumDocs.tsx` (4740, generated) | Framer code component generated from `index.html`, stamped `// source-sha256:` | `docs/framer/ContinuumDocs.tsx` | Regenerated by the TS generator | — |
| `docs/framer/build_framer.py` (366) | Generator: extracts style, body and script; turns `@media` into `.cn-*` classes; logo placeholder; font props; stamps the sha256 | `docs/framer/build-framer.ts` (`node docs/framer/build-framer.ts`) | Port line for line (regexes, the media-to-class transform with breakpoints 1024/768/480 → `cn-tablet`/`cn-mobile`/`cn-small`, a hand-written brace parser instead of `parse_rules`, sha256 via `node:crypto`). Output must keep the `// source-sha256: <hex>` header in the first 2000 characters. | M |
| `docs/framer/README.md` (50) | How to use the component in Framer, font sources, regenerating | same path | Regenerate command: `pnpm docs:framer` | S |
| `tests/unit/test_framer_component_in_sync.py` | Stamp present; generator emits the stamp; stamp == sha256(index.html); skip if files are missing | `tests/docs/framer-in-sync.test.ts` | Same 3 tests, same messages, `describe.skipIf` | S |
| `docs/assets/*` (`continuum-logo.png`, `continuum-logo-dark.png`, `logo.jpeg`, `shyftlabs-logo.svg`, `ABCMonumentGrotesk-Regular.otf`, `PPSupplySans-Regular.otf`, `Screenshot 2026-05-26 at 1.58.59 PM.png`) | Images and fonts | `docs/assets/*` | Copy. The screenshot is not referenced by any doc: **do not copy** (flag it). Font licences (ABC Monument Grotesk, PP Supply Sans are commercial) must be checked before republishing; same files, same exposure as today. | XS |
| `CHANGELOG.md` | Keep a Changelog history 0.2.0 → 2.1.0 | root `CHANGELOG.md` | Starts fresh with `## [Unreleased]` and a note: "History before the TS port: see the Python CHANGELOG". Changeset aggregation (§5.6). | S |
| `CONTRIBUTING.md` | CoC, Apache-2.0, DCO, branch model and protection table, Conventional Commits, PR checklist, review SLAs (3/7 working days), releasing, local setup, code quality, bug and feature templates, label axes, security | `CONTRIBUTING.md` | Same text; tooling commands swapped (§5.1); local setup: `corepack enable && pnpm install && pre-commit install && pre-commit install --hook-type pre-push && cp .env.template .env && pnpm infra:up && pnpm test`. Required checks list updated. | S |
| `SECURITY.md`, `CODE_OF_CONDUCT.md`, `MAINTAINERS.md`, `LICENSE`, `NOTICE` | policy and legal | same | `SECURITY.md`: supported-versions table for the npm packages; private advisory channel unchanged. Others verbatim; NOTICE names the TS port. | XS |
| `AGENTS.md` (knowledge pack) | What Continuum is, layout, setup invariants, core API, gotchas, doc map, hackathon tips, streaming events table, memory CRUD, hooks, provider quirks, error patterns, context compression, few-shot, **banned APIs** | `AGENTS.md` | Full rewrite in TS. Keep every section, including the streaming `EventType` table (data keys stay snake_case) and the banned-API list translated (`transfer_to_<target>` → the real prefix `handoff_to_<target>`; `Route(target=)` → `agentName`; and so on). **Fix the stale layout block** (wrong playground list; "13 skills" while there are 16). | L |
| `CLAUDE.md` | RuFlo rules plus project facts | `CLAUDE.md` | Only the project-fact sections (§5.1) | XS |
| `.cursor/rules/continuum.mdc` (10.6 KB) | Cursor always-on rule (a mirror of AGENTS.md) | same path | Regenerated from AGENTS.md (same content, Cursor front-matter) | S |
| `.claude/skills/continuum-*` (16: agent, claude-code, codex, cursor, evaluation, handoffs, llm-providers, memory, observability, quickstart, recipes, streaming, temporal, testing, tools-mcp, workflows) | Invocable per-topic assistant skills | same paths | Rewrite each for TS. `continuum-testing` becomes the guide for §2 helpers (container injection, `ioredis-mock` instead of fakeredis, cassettes, `stub<T>`). The other `.claude/skills/*` (agentdb-*, swarm-*, v3-*, github-*, sparc…) are claude-flow scaffolding: not ported. | L |
| `.env.template` (212 lines, 75 vars) | All env settings with comments | `.env.template` | Byte copy. If plan 06 adds TS-only settings, append them in a marked TS section. | XS |
| `.github/ISSUE_TEMPLATE/*`, `pull_request_template.md`, `CODEOWNERS` | contributor UX | same | §5.1 | XS |
| `playground/data-label-clinic/docs/*` (7 files: `F3-server-trust.md` 378, `F6-memory.md` 402, `F7-approval.md` 626, `TESTING_GUIDE.md` 156, `labels-and-policy.md` 355, `namespacing.md` 499, `system-one-approval.md` 188) plus `README.md` (134) | Security finding guides for the clinic demo | `playground/data-label-clinic/docs/*` | Port with the app (§7); commands → `node`/`pnpm`; Python snippets → TS | M |
| `playground/gateway-local-shop/TROUBLESHOOTING-gateway-env.md` (78) | Smart Gateway env troubleshooting | same path | Stale shell exports vs `.env`; Node's `process.loadEnvFile` does **not** override existing env, the opposite of `load_dotenv(override=True)`. Document the TS loader rule (§7.0). | S |
| `playground/headroom-compression-incident-desk/README.md` (108), `benchmark_results.md` (14) | Rig usage and recorded numbers | same paths | `benchmark_results.md` is regenerated by the TS benchmark (the numbers may differ, see §7) | S |
| `playground/frontend/*/README.md` | Frontend usage | unchanged | already JS | — |

New TS-only pages:

- `docs/runtime-support.md`: Node/Bun/Deno/edge matrix per package, optional peers, known gaps (MLX, local NLI).
- `docs/migration-from-python.md`: a name map (snake→camel), pydantic→zod, decorators→wrappers, sync mirrors, error class names.
- `docs/interop.md`: running Python and TS against the same Redis, Temporal and Langfuse; conformance guarantees; `SESSION_ID_SECRET` sharing.
- `docs/testing.md`: the public testing story for users, i.e. the user-facing parts of §2: container injection, `@shyftlabs/continuum-system-one/testing`, cassettes.

### 6.3 Docs checks

- `tests/docs/snippets.test.ts`:
  1. extracts every ```` ```ts ```` block from `docs/**/*.md`, `README.md`, `AGENTS.md` and the skills;
  2. writes the blocks to a temp project that depends on the workspace packages;
  3. runs `tsc --noEmit` once.

  Blocks marked ```` ```ts nocheck ```` are skipped. This generalises the two Python doc tests.
- `agent-imports.test.ts` and `session-examples.test.ts` port the existing ones 1:1 (§6.2).
- A link check runs over `docs/**` with lychee (`lycheeverse/lychee-action`), offline mode for relative links.

---

## 7. Playground plan: every app → TS port plan

### 7.0 Common decisions for all Python playground apps

| Python | TS |
|---|---|
| FastAPI + uvicorn + pydantic request models | **Hono** (`hono` + `@hono/node-server`; runs unchanged on Bun via `Bun.serve` and Deno via `Deno.serve`) + zod validation (`@hono/zod-validator`). Same routes, same JSON keys (snake_case), same ports. |
| Inline HTML string returned by `GET /` (all 6 web apps carry their UI inside `web.py`) | Extract each page **verbatim** to `playground/<app>/public/index.html`, served by `GET /`. The page JS calls the same endpoints, so no frontend rewrite is needed. |
| `StreamingResponse` / SSE (`/chat/stream`, `/chat-stream`) | Hono `streamSSE` with the same event payloads |
| FastMCP servers (streamable HTTP, SSE, stdio) | `@modelcontextprotocol/sdk`: `McpServer` + `StreamableHTTPServerTransport` (stateless mode, as FastMCP uses), `SSEServerTransport`, `StdioServerTransport`. Resources (`shop://catalogue`, `shop://products/{product_id}`) use `ResourceTemplate`. Same tool names, descriptions (byte-identical, since tool digests and pins depend on them) and schemas. |
| `config.py` with `load_dotenv(override=True)` plus clearing stale gateway exports | `src/config.ts`: a tiny loader that parses the repo-root `.env` (with `node:util` `parseEnv`, Node ≥22) and **assigns over** `process.env` (override semantics), then deletes the gateway vars (`SMART_GATEWAY_URL`, `SMART_GATEWAY_API_KEY`, `SMART_GATEWAY_DEFAULT_MODE`, `EMBEDDER_API_BASE`, `EMBEDDER_API_KEY`) when they are absent from the file. It must run before any `@shyftlabs/continuum-*` import, which in ESM means `node --import ./src/config.ts src/web.ts`. Shared as `playground/_shared/load-env.ts`, not copied 7 times. |
| `argparse` CLIs | `node:util` `parseArgs` |
| Playground pytest files (`test_*.py`) | vitest under `playground/<app>/test/*.test.ts`, run with `pnpm --filter @shyftlabs/continuum-playground-<app> test`. They stay out of the default `pnpm test`, as in Python (not collected). The parity map includes them. |
| Live demo scripts named `*_test.py` (they need live servers) | `scripts/*.live.ts`, not vitest. Keeps the documented naming split ("`*_test.py` = runnable demo, `test_*.py` = pytest") in a clearer form. |
| Each app is a private workspace package `@shyftlabs/continuum-playground-<app>` with `"scripts": { "server", "web", "cli", "test" }` | `node --import ../_shared/load-env.ts src/<x>.ts` (Node type stripping; the app code uses erasable syntax only) |

### 7.1 `playground/data-label-clinic/`

Data-label enforcement glassbox: model routing, tools, memory and telemetry gates; MCP server trust (F3), memory provenance (F6), human tool approval (F7), System One approval.

- **Files:**
  - `agent.py` 839: clinic agent with `policy_store`, `tool_data_labels` (namespaced), memory write gate.
  - `config.py` 744: PolicyStore rules `phi-no-cloud-model`, `phi-no-exfiltration-tools`, `phi-never-persisted`, `phi-redact-telemetry`, `phi-no-short-term`, `external-no-outbound-email`; models `CLOUD_MODEL=gpt-4o`, `ONPREM_MODEL=gpt-4o-mini`; approval-handler selection.
  - `approval_ui.py` 166: the `ask` mode, where the browser polls `/approval/pending` while `/chat` blocks; plus the `queue` mode.
  - `approval_temporal.py` 181: durable approval driver through `continuum.temporal` `temporal_tool_approval`.
  - `server.py` 222: clinic MCP on :8911 with `clinic_info`, `lookup_patient`, …
  - `pharmacy_server.py` 249: pharmacy MCP on :8912, bearer-token protected, overlapping `lookup_patient`.
  - `review.py` 92: prints catalogues, `--write-pins`.
  - `web.py` 900: UI on :8910. Routes: `/`, `/chat`, `/chat/stream`, `/policies`, `/telemetry/inspect`, `/memory/write`, `/memory/list`, `/memory/delete`, `/approval/pending`, `/approval/queued`, `/approval/answer`, `/approval/decide`, `/memory/approve`, `/memory/clear`, `/status`.
  - `hidden_char_test.py` 168: live; Milvus; invisible codepoints stripped on a memory write.
  - `memory_provenance_test.py` 242: live; vector store + model key.
  - `test_server_trust.py` 1376: 89 tests, Layer A for F3.
  - `test_system_one_approval.py` 380: 28 tests.
  - `docs/` (7 files), `README.md`.
- **Env:** `CLINIC_APPROVAL` (ask/queue/temporal), `CLINIC_APPROVAL_TIMEOUT`, `CLINIC_DIR`, `CLINIC_FILTER`, `CLINIC_INFO`, `CLINIC_PIN_GATE`, `CLINIC_POISON`, `CLINIC_RECALL`, `CLINIC_TOOLS`, `SYSTEM_ONE_BACKEND`, `OPENAI_API_KEY`, `MEMORY_ENABLED`, `VECTOR_STORE_PROVIDER=milvus` (for the live scripts).
- **Frontend:** inline HTML in `web.py` (chat plus a per-turn glassbox: taint, model used, gate decisions, approval prompts).
- **TS port:**
  - `src/{agent,config,approval-ui,approval-temporal,server,pharmacy-server,review,web}.ts`, `public/index.html`;
  - `scripts/{hidden-char,memory-provenance}.live.ts`;
  - `test/{server-trust,system-one-approval}.test.ts` (117 tests);
  - `docs/*`.
  - The `test_server_trust.py` subprocess and `importlib` tricks (it imports `web`, `agent` and `approval_ui` modules and spawns servers) become dynamic `import()` of the app modules plus `child_process.spawn("node", [...])` for the servers.
  - **Depends on:** tools (pinning, trust, namespacing), agent (approval, `system_one_approval_handler`), security policy, memory provenance, session redaction, observability `data_redaction`, temporal approval, system-one.
- **Effort:** XL, about 6 days, after plans 04, 05, 07 and the 02 approval work.

### 7.2 `playground/decision-trace-timetravel/`

Month-end financial close expressed in all 9 multi-agent patterns plus handoff. The materiality threshold is the universal fork lever: lowering it below $2M flips `CONTROL_ISSUE` → `CLEAN` deterministically, because the verdict comes from the `compute_consolidation(threshold)` tool.

- **Files:**
  - `agents.py` 576: `build_sequential`, `build_supervised`, `build_planning`, `build_loop`, `build_reflection`, `build_parallel`, `build_scatter`, `build_router`, `build_debate`, `build_handoff`, `BUILDERS`.
  - `config.py` 57: turns `DECISION_TRACE_ENABLED` on; `mcp_url http://localhost:8896/mcp`.
  - `server.py` 204: MCP on :8896 with `get_close_data` (7 discrepancies, D1 = $2M), `get_materiality_policy` ($5M seeded), `get_intercompany`, …, `compute_consolidation`.
  - `web.py` 681: UI on :8087. Routes: `/status`, `/runs`, `/trace/{run_id}`, `/run`, `/fork`, `/branch`, `/diff`, `/`.
- **Frontend:** inline HTML (run tree, trace viewer, fork form, diff).
- **TS port:** `src/{agents,config,server,web}.ts`, `public/index.html`. Uses `runner.fork`, `Forkable` workflows, `diffTraces` and the Redis trace store (plan 02 trace).
- **Effort:** L, about 3 days.

### 7.3 `playground/gateway-local-shop/`

A single shop agent over `MCPServerStreamableHttp` against a local FastMCP shop, run through the Smart Gateway or a direct provider.

- **Files:**
  - `agent.py` 437: LocalShopAgent with tool attention config, timing probe, sanitisation, logging.
  - `cli.py` 175: terminal chat with health and metrics.
  - `config.py` 79.
  - `server.py` 174: streamable HTTP on :8888. Tools `search_products`, `get_product`, `add_to_cart`, `view_cart`, `checkout`; resources `shop://catalogue`, `shop://categories`, `shop://products/{product_id}`.
  - `server_sse.py` 151: SSE on :8889.
  - `server_stdio.py` 154: stdio.
  - `verify_transports.py` 289: checks 4 transports (HTTP, SSE, stdio, in-process Function).
  - `context_test.py` 397: a web demo of context compression on :8081 with routes `/`, `/chat`, `/context-events`, `/status`.
  - `e2e_test.py` 86: a live shopping flow.
  - `test.py` 194: Smart Gateway checks (metadata injection, `x-portkey-router-mode`, session key rules).
  - `test_agent_logging.py` 208: 6 tests; the session line must not print the raw session id.
  - `test_memory_list.py` 246: 15 tests; F6 provenance labels on `/memory/list`.
  - `timing_report.py` 211: rolls up `CONTINUUM_TIMING_LOG` JSONL by turn id.
  - `web.py` 581: UI on :8081. Routes: `/`, `/chat`, `/chat/stream`, `/memory/list`, `/memory/delete`, `/memory/approve`, `/memory/clear`, `/status`.
  - `TROUBLESHOOTING-gateway-env.md`, `assets/logo.jpeg`.
- **Frontend:** inline HTML.
- **TS port:**
  - `src/{agent,cli,config,server,server-sse,server-stdio,web,context-demo}.ts`;
  - `scripts/{verify-transports,e2e,gateway-check,timing-report}.live.ts`;
  - `test/{agent-logging,memory-list}.test.ts`.
  - `test_local_shop_resources.py` (in the SDK suite, 26 tests) imports `src/server.ts`.
  - The stdio server is spawned as `node src/server-stdio.ts`.
  - Timing JSONL format: identical keys, so `timing_report` works on either runtime's log.
- **Effort:** L–XL, about 4 days.

### 7.4 `playground/gateway-multi-agent-shop/`

All workflow modes through the Smart Gateway, with per-agent `gateway_mode` tiers (strict, modest, quality).

- **Files:**
  - `agents.py` 176: reusable sub-agents.
  - `workflows.py` 1188: 14 modes in `MODES` — `sequential`, `parallel`, `loop`, `scatter`, `supervised`, `planner`, `debate`, `reflection`, `router`, `handoff`, `router-system-one`, `loop-system-one`, `reflection-system-one`, `supervised-system-one`.
  - `cli.py` 161: `--mode`.
  - `config.py` 80.
  - `server.py` 245: MCP on :8890.
  - `web.py` 411: UI on :8082 with routes `/`, `/chat`, `/status`.
  - `headroom_multiagent_test.py` 426: headless; Headroom per-run compressor isolation across fan-out and handoff (Tier 1 deterministic with the sidecar; Tier 2 with an LLM).
  - `test_workflows.py` 819: 57 tests on how the demo's workflows are configured.
- **Frontend:** inline HTML.
- **TS port:** `src/{agents,workflows,cli,config,server,web}.ts`, `scripts/headroom-multiagent.live.ts`, `test/workflows.test.ts` (57). Needs plans 02 (all workflows plus System One seams), 03 (headroom compressor contextvar → ALS) and 07 (System One).
- **Effort:** XL, about 4–5 days.

### 7.5 `playground/headroom-compression-incident-desk/`

On-call copilot that exercises every Headroom path: Phase 1 compression and Phase 2 CCR retrieval.

- **Files:**
  - `agent.py` 347: glassbox chat returning tokens before and after, transforms, CCR hashes and retrieve calls.
  - `benchmark.py` 316: gross compression at the sidecar `/v1/compress`, no LLM; `KOMPRESS=1` adds scenario 9.
  - `benchmark_results.md`.
  - `config.py` 114: forces `HEADROOM_ENABLED=true`, preflights the sidecar :8787.
  - `data.py` 386: seeded synthetic data (~4,000 log lines, 43 order rows, …) plus `GROUND_TRUTH`.
  - `e2e_test.py` 497: spawns the server, real sidecar plus gpt-4o-mini, scenarios 1–8, 10, 11 (9 with `KOMPRESS`).
  - `server.py` 142: MCP on :8921 (`fetch_logs`, `query_orders_db`, …).
  - `web.py` 489: UI on :8920. Routes: `/`, `/sidecar`, `/sidecar-toggle`, `/forge`, `/chat`, `/chat-stream`, `/chat-rag`, `/messages-dump`.
  - `README.md`.
- **External:** the Headroom sidecar (a Python tool, `uv run headroom proxy --port 8787`) stays a sidecar; it speaks HTTP, so it is language-agnostic.
- **Frontend:** inline HTML.
- **TS port:** `src/{agent,config,data,server,web}.ts`, `scripts/{benchmark,e2e}.live.ts`.
  - `data.py` uses Python's seeded `random`. `GROUND_TRUTH` is computed from the generated data itself, so TS may use its own seeded PRNG (`mulberry32`, as plan 07 decided for evaluation). The e2e assertions stay valid.
  - Byte-identical data with Python would need a Mersenne Twister port; not done, since nothing requires it.
  - `benchmark_results.md` is regenerated and marked as the TS run.
- **Effort:** L, about 3 days.

### 7.6 `playground/temporal-leadflow/`

AI lead discovery and outreach on Temporal: 3 parallel scraper agents → scoring with `output_schema=RankedLeadList` → human approval step → voice agent with mock Twilio tools and a `crm_lookup` handoff with `return_to_parent=True`.

- **Files:**
  - `agents/scoring.py` 51, `agents/scrapers.py` 69, `agents/voice.py` 80;
  - `config.py` 58 (task queue `leadflow`);
  - `schemas.py` 53 (pydantic plus enum);
  - `temporal/campaign.py` 83 (`WorkflowInput`: ParallelStep → AgentStep → ApprovalStep → AgentStep);
  - `temporal/worker.py` 107 (`setup_registry`, `start_worker`, `stop_worker`);
  - `tools/mock_twilio.py` 219 (in-process MCP: `call_lead`, `leave_voicemail`, `check_availability`);
  - `web.py` 843: UI on :8085. Routes: `/health`, `/campaign`, `/campaign/{id}/status`, `/campaign/{id}/approve`, `/campaign/{id}/reject`, `/campaigns`, `/`;
  - four `__init__.py`.
- **Frontend:** inline HTML.
- **TS port:**
  - `src/agents/{scoring,scrapers,voice}.ts`, `src/schemas.ts` (zod `RankedLeadList`, enum as a `z.enum`), `src/temporal/{campaign,worker}.ts`, `src/tools/mock-twilio.ts` (`McpServer` over `InMemoryTransport`, or `MCPServerFunction` from plan 04), `src/web.ts`, `public/index.html`.
  - TS Temporal specifics: the worker uses `@shyftlabs/continuum-temporal`'s prebuilt workflow bundle (plan 07), and agents run only in activities.
  - The voice-agent note ("requires OpenAI-compatible models; Gemini rejects function_response…") is kept.
- **Effort:** L, about 3 days.

### 7.7 `playground/frontend/commerce-chat/`

Vite 7 + React 19 + Tailwind v4 + shadcn chat UI for a "Petco agent". It renders OpenAI Apps-SDK-style widgets from `run_artifacts` (`meta['openai/outputTemplate']` → `src/widgets/<name>`, data via `window.openai.toolOutput`). There are 12 widget folders: appointment-list, book-appointment, cart, category-list, pizzaz-order, product-info, product-list, products, store-search, plus helper hooks.

- **Backend:** `VITE_API_URL` (default :8088), endpoints `/chat`, `/chat/stream`, `/info` (and `/memory/info`), `/session/new`, `/session` (clear), from `public/agents.json`. **The backend it was written for (`playground/commerce-chat/`) no longer exists in the Python repo**, so the frontend is orphaned.
- **Port:** already TS/JSX. Move it as-is into the pnpm workspace (`@shyftlabs/continuum-playground-commerce-chat`, keeping its own `package.json`, but use the workspace lockfile instead of its `package-lock.json`).
- Optionally, point `agents.json` at the gateway-local-shop TS web app by adding the 3 missing aliases there (`/info`, `/session/new`, `DELETE /session`) and returning `run_artifacts`. Only do this if the frontend is kept (§9).
- **Effort:** S (move), plus M if it is re-wired to a backend.

### 7.8 `playground/frontend/assortment/`

A Next.js 16 + shadcn starter: one page (`app/page.tsx`, 119 lines), `components/ui/{button,card}`, theme provider. **Its backend (`playground/assortment/`, the FastAPI endpoint named in AGENTS.md and docs/README) no longer exists.** There is no Continuum code in it.

- **Port:** move it as-is, or drop it (§9). Recommendation: drop it in both repos, since it demonstrates nothing about the SDK.
- **Effort:** XS.

### 7.9 Stale references to fix while porting

AGENTS.md and docs/README list the playgrounds `memory-modes-demo/`, `sdk_feature_test/`, `commerce-chat/`, `fetch-agent/`, `assortment/`. None exist. The TS docs list the 7 real apps above. The "hackathon tips" ("Start from `playground/memory-modes-demo/`") are rewritten to start from `gateway-local-shop`.

### 7.10 Playground totals

About 14,500 Python lines plus 2,700 doc lines across 6 apps; the 2 frontends are already JS. Total about 24 developer-days. All apps come after the SDK packages they use: the clinic and multi-agent-shop come last.

---

## 8. Scripts and CLI parity

### 8.1 `scripts/` (Python → TS; run with `node scripts/<x>.ts`, using Node ≥22.18 native type stripping, so no `tsx` dependency; Bun and Deno run them directly)

| Python | What it does | TS | Notes | Effort |
|---|---|---|---|---|
| `scripts/health_check.py` (282) | Checks every SDK dependency through `core.health.get_health_checker()` | `scripts/health-check.ts`; `pnpm health` | See below | S |
| `scripts/bench_memory_write_mode.py` (148) | Times how long `SessionClient.add_message` takes to return in `memory_write_mode` sync vs background, with a mocked mem0 latency (`AsyncMock`); no infrastructure | `scripts/bench-memory-write-mode.ts`; `pnpm bench:memory-write` | See below | S |
| `scripts/check_structured_output.py` (268) | Live, by hand before a release (not CI): structured output across real providers | `scripts/check-structured-output.ts`; `pnpm check:structured-output [models...]` | See below | S |
| `tests/integration/redis_tls/gen_certs.sh` | Self-signed CA plus server cert for the TLS Redis test | `packages/session/test/integration/redis_tls/gen_certs.sh` (verbatim) | Path change plus the compose volume fix (§5.9) | XS |
| `docs/framer/build_framer.py` | Framer component generator | `docs/framer/build-framer.ts` | §6.2 | M |
| `evaluation/build_golden_dataset.py`, `generate_eval_dataset.py` | TaxPilot dataset scripts | owned by plan 07 WP9 | — | — |

Behaviour each port must keep:

- **`health-check.ts`**
  - Flags: `-s/--service` with choices `redis`, `vector_store`, `qdrant`, `milvus`, `langfuse`, `llm`; `-t/--timeout` (float, default 10); `-j/--json`; `-v/--verbose`; `-q/--quiet`.
  - Single service: `{status, total_latency_ms, checked_at, checks:{name: result.to_dict()}}`. All services: `checker.check_all(timeout).to_dict()`.
  - Exit 0 when healthy or degraded, 1 when unhealthy, timed out or failed. An unknown service prints the list and exits 1.
  - `--json` on a timeout prints `{"status":"unhealthy","error":"Health check timed out"}`.
  - Table layout `SERVICE │ STATUS │ LATENCY │ MESSAGE`, a summary line, recommendations per unhealthy service.
  - Port with `parseArgs`, `getHealthChecker()` from core, and `AbortSignal.timeout(ms)` instead of `asyncio.wait_for`. Same JSON keys.
  - Python loads `.env` from the repo root; TS uses `process.loadEnvFile`.
- **`bench-memory-write-mode.ts`**
  - Flags: `--iterations` (default 50), `--mem-latency-ms` (default 250).
  - Port with `vi`-free stubs (a plain async function with `setTimeout`), the real `BackgroundTaskRegistry` and `SessionClient` from session/core, `performance.now()` and a small `statistics.median/mean` helper.
  - The output table matches Python.
- **`check-structured-output.ts`**
  - Default models: `gpt-4o-mini`, `claude-haiku-4-5-20251001`, `gemini/gemini-2.5-flash`; overridable through positional args.
  - Loads `.env` with override and clears stale gateway exports (`SMART_GATEWAY_URL`, `SMART_GATEWAY_API_KEY`, `SMART_GATEWAY_DEFAULT_MODE`, `EMBEDDER_API_BASE`, `EMBEDDER_API_KEY`) when they are absent from `.env`.
  - The `Review` schema (`sentiment: str, score: float, summary: str`) becomes zod.
  - It checks both `runner.run()` and `runner.runStream()`, where the final event carries the structured output as a dict that is re-validated.
  - A model without a key is `SKIPPED`, not failed. It reports per model and exits non-zero on any failure.
  - It uses the shared `playground/_shared/load-env.ts` logic, moved to `scripts/_lib/load-env.ts` and imported by both.

### 8.2 `continuum` CLI parity (implementation owned by plan 04 WP7; this section owns the parity checks)

Python commands (`src/continuum/cli.py`, console script `continuum = continuum.cli:main`):

| Command | Args | TS (`@shyftlabs/continuum-cli`, bin `continuum`) |
|---|---|---|
| `continuum up [minimal\|standard\|full]` | default `minimal`; writes the managed `.env` block (`# >>> continuum managed >>>` … `# <<< continuum managed <<<`) with `VECTOR_STORE_PROVIDER`, `LANGFUSE_ENABLED`, `TEMPORAL_ENABLED` per profile; ensures a strong `MINIO_ROOT_PASSWORD` | same |
| `continuum down [-v]` | all profiles activated (`_LIFECYCLE_ALL_PROFILES = {down, ps, logs}`) | same |
| `continuum status` | `docker compose ps` | same |
| `continuum logs [SERVICE] [-f]` | | same |
| `continuum config-path` | prints the bundled compose path | prints `packages/cli/assets/docker-compose.yml` resolved inside the installed package |
| `continuum mcp inspect URL [--name N] [--write-pins PATH]` | review a streamable-HTTP server catalogue | same |
| `continuum mcp diff SERVER [...]` | diff against `tool-pins.json` | same |
| `continuum mcp approve SERVER [--tool T ...] [--all] [...]` | accept a catalogue | same |
| `continuum mcp rename OLD NEW [...]` | move approvals | same |

Parity checks this plan adds:

1. `packages/cli/test/unit/cli.test.ts` and `cli-minio-secret.test.ts` port the 15 + 9 unit tests verbatim (profile specs, argv builder, bundled file resolution, idempotent managed `.env` writer, MinIO secret bootstrap).
2. `packages/cli/test/integration/cli-compose.test.ts` ports the 7 Docker tests (`docker compose config` service sets per profile; skipped without Docker).
3. Conformance `cli/*` fixtures: the managed block text, the compose argv per command and profile, and the MinIO messages, all `bytes`.
4. Exit codes: usage error 2, help 0, `docker` missing → the same message and code as `_docker_available()`. Help **text** is not compared, because argparse and commander format differently; the option names, choices and defaults are compared through a `--json-spec` hidden flag that dumps the parser definition. That flag is checked against a fixture produced from Python's `build_parser()` by `conformance/generators/python/generate_cli.py`.
5. Distribution:
   - `npx @shyftlabs/continuum-cli up`, `pnpm dlx`, `bunx @shyftlabs/continuum-cli`, `deno run -A npm:@shyftlabs/continuum-cli`.
   - **Bin-name clash:** a machine with both the Python and the npm package installed has two `continuum` binaries, and the first on PATH wins. They are functionally equivalent, because the compose file, project name and `.env` block are identical. This is documented in installation.md. No alias is added.

### 8.3 Root `package.json` scripts (the task runner; Python equivalent in brackets)

```jsonc
{
  "build": "pnpm -r --filter './packages/*' build",                 // [python -m build]
  "typecheck": "tsc -b",                                              // [mypy src/continuum]
  "lint": "biome ci .",                                               // [ruff check . && ruff format --check .]
  "format": "biome check --write .",                                  // [ruff format .]
  "test": "vitest run --project unit --project conformance",          // [pytest tests/unit]
  "test:integration": "vitest run --project integration",             // [pytest -m integration]
  "test:e2e": "vitest run --project e2e",                             // [pytest tests/e2e]  (CONTINUUM_CASSETTES=replay|record|off)
  "test:playground": "pnpm -r --filter './playground/*' test",        // [pytest playground/<app>/test_*.py]
  "coverage": "vitest run --project unit --coverage",                 // [pytest --cov]
  "parity:collect": "node scripts/parity/collect-ts.ts",
  "parity:check": "node scripts/parity/check.ts",
  "conformance": "vitest run --project conformance",
  "docs:check": "vitest run tests/docs",
  "docs:api": "typedoc",
  "docs:framer": "node docs/framer/build-framer.ts",
  "infra:up": "node packages/cli/dist/bin.js up",                    // [continuum up]
  "infra:down": "node packages/cli/dist/bin.js down",
  "infra:status": "node packages/cli/dist/bin.js status",
  "health": "node scripts/health-check.ts",                          // [python scripts/health_check.py]
  "bench:memory-write": "node scripts/bench-memory-write-mode.ts",
  "check:structured-output": "node scripts/check-structured-output.ts",
  "changeset": "changeset",
  "version-packages": "changeset version && node scripts/release/aggregate-changelog.ts",
  "release": "pnpm build && changeset publish"
}
```

---

## 9. Decisions needed from Purav (each has a default the plan uses)

1. **Conformance home:** `conformance/` inside the TS monorepo, with the Python repo consuming it through a CI checkout (default), **or** a separate `continuum-conformance` repo used as a submodule by both.
2. **Orphan frontends** `commerce-chat` and `assortment`: default is to move commerce-chat as-is and drop assortment. Alternative: re-wire commerce-chat to the TS local-shop backend.
3. **Docs site:** one `docs/index.html` per SDK (default), or one shared site with Python/TS tabs.
4. **JSR publishing** for Deno users in addition to npm: default no (Deno consumes `npm:` specifiers).
5. **Upstream Python PRs** this plan relies on:
   - `tests/conformance/test_conformance.py` plus `CONFORMANCE_REF`;
   - `tests/_cassettes.py` (respx) and cassette replay in Python CI;
   - adding mypy, integration (minimal profile) and the `test_issue*` files to Python CI;
   - removing the unused dev deps (`pytest-mock`, `pytest-timeout`, `pytest-xdist`).

   Default: propose them to the Python repo. The TS port does not block on them, because conformance drift runs from the TS side.

---

## 10. Work packages for this group

| WP | Scope | Output | Depends on | Acceptance | Effort |
|---|---|---|---|---|---|
| **08-WP1** Monorepo skeleton | §5.1–5.5, 5.10 configs | `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`/`tsconfig.json`, `biome.json` (+ grit plugin), `tools/tsup.preset.ts`, `vitest.workspace.ts`, `.pre-commit-config.yaml`, `.editorconfig`, `.changeset/`, `typedoc.json`, the package template, root md files copied (§6.2 XS rows) | master plan package list | an empty `@shyftlabs/continuum-core` builds ESM+CJS; publint and attw pass; `pnpm lint`, `typecheck`, `test` green on Node 22/24 | 1.5 d |
| **08-WP2** test-utils | all of §2 | `packages/test-utils/src/**` with a self-test per helper | WP1; container/settings/logging interfaces from plans 03/06 (stubbed until they land) | helpers used by the first ported group; Bun and Deno run the test-utils self-tests | 2 d |
| **08-WP3** Parity tooling | §3.4 | `scripts/parity/*`, `conformance/parity/*` (python-nodes.json for 3,006 + 196 playground nodes) | WP1, a Python checkout in CI | `pnpm parity:check` prints a per-package table; a fake unmapped node fails it | 1 d |
| **08-WP4** Conformance framework | §4 | `conformance/` tree, `case.schema.json`, Python generators for pycompat, session, trace and cli, TS runners, Python runner, drift and interop jobs | WP1, WP2; fixtures are filled in by each group's WP | drift job green; the interop round trip for sessions and traces passes on Node 22 with Redis | 3 d (+ per-group fixtures inside their WPs) |
| **08-WP5** LLM cassettes | §3.5 | cassette format, TS `cassette()`, Python `tests/_cassettes.py` (upstream PR), scrubber, scanner, nightly record job | WP2, plan 03 `fetch` injection | the 60 e2e and 6 LLM-integration tests replay offline in both languages | 2 d |
| **08-WP6** CI and release | §5.6–5.9 | `ci.yml`, `nightly.yml`, `release.yml`, `security-scan.yml`, `docs.yml`, `scripts/sync-infra.ts`, `scripts/release/aggregate-changelog.ts`, `version.test.ts` template | WP1, WP4 | every job in §5.8 runs; a dry-run release on a fork publishes `2.1.0-alpha.0` with provenance | 1.5 d |
| **08-WP7** Docs | §6 | all mapped pages, `tests/docs/*`, framer generator, typedoc, AGENTS.md, Cursor rule, 16 skills | each group's API being final for its page | `pnpm docs:check` green (all `ts` blocks compile); `docs:api` with no validation warnings; framer stamp test green | 10 d (spread across the port; each group writes its own page) |
| **08-WP8** Playground | §7 | the 6 apps plus the moved frontends | plans 02–07 complete for the APIs each app uses | each app's routes return the same JSON keys as Python for a scripted session; the 196 playground tests ported (or mapped in exceptions); live scripts run against real services once | ~24 d |
| **08-WP9** Scripts and CLI parity | §8 | 3 scripts, CLI parity fixtures, `--json-spec` check, root scripts | plan 04 WP7, core health checker, session | script outputs match Python for the same inputs (health JSON keys, bench table, structured-output report); CLI conformance fixtures green | 1.5 d |

Ordering: WP1 → WP2 → (WP3, WP4, WP6 in parallel) → WP5, after plan 03's provider `fetch` seam → WP7 and WP9 alongside the groups → WP8 last.

Test-porting volume is carried by plans 01–07: 58,449 Python test lines and 3,003 real tests, about 1.3× the line count in TS because of explicit stubs instead of MagicMock. This plan provides the shared infrastructure, rules and gates they use.
