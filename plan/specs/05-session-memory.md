# 05 — Session & Memory (`continuum.session`, `continuum.memory`) → TypeScript

Source: `src/continuum/session/**` (12 files, 3,766 lines) and `src/continuum/memory/**` (11 files, 5,126 lines). **23 files, 8,892 lines total.** Every file below was read completely.

Target packages:

| npm package | dir | contents | runtime deps |
|---|---|---|---|
| `@shyftlabs/continuum-session` | `packages/session/src/` | types, base, config, exceptions, identity, ownership, principal, provider registry, in-memory provider, `SessionClient` | `zod`, `@noble/hashes` (sync HMAC on every runtime), core/observability/logging packages |
| `@shyftlabs/continuum-session-redis` | `packages/session-redis/src/` | `RedisSessionProvider` | `ioredis` (Node/Bun/Deno). The edge variant uses `@upstash/redis`; see §4.7 |
| `@shyftlabs/continuum-memory` | `packages/memory/src/` | types, base, config, exceptions, scopes, provider registry, `MemoryClient`, `IntelligentMemoryClient` | `zod`, core/security/llm packages |
| `@shyftlabs/continuum-memory-mem0` | `packages/memory-mem0/src/` | `Mem0Provider`, filtered-memory gate | `mem0ai` (the `mem0ai/oss` entry), optional `@zilliz/milvus2-sdk-node`, `@qdrant/js-client-rest` (pulled in by mem0) |

---

## 1. Overview

### 1.1 What the group does

- **Session (short-term memory).** Session history is stored per conversation as a list of `SessionMessage` JSON blobs plus one `SessionMetadata` JSON blob, both with a TTL. The default store is Redis. The client falls back to an in-process store when Redis is not configured, cannot be reached, or drops mid-session; it reports this through `persistence_degraded` and the gauge metric `session_persistence_degraded`. Session ids are deterministic: `c:{conv}:u:{user}` or `u:{user}`. When hashing is on they become `s_` + HMAC-SHA256[:32], and legacy plaintext sessions are migrated on first touch. A random UUID4 is used when there is no user. `SessionClient` also does these things:
  - It applies an ownership check against the **principal** bound in context (`open` / `audit` / `enforce`).
  - It writes each message to long-term memory, either synchronously or in the background. Inside a Temporal activity it always writes synchronously.
  - It runs the `pre_store_filter` delete-after-write fallback and calls the `on_stored` callback.
  - It handles `get_relevant_memories`.
- **Memory (long-term memory).** `MemoryClient` sits in front of a provider registry. The only built-in provider is `mem0`, backed by Qdrant or Milvus. The client handles:
  - **Scoping.** `memory_isolation` is one of shared / user / agent / conversation, plus custom scopes registered at runtime.
  - **Policy gate.** Reads and writes are checked against `memory:<op>:<scope>` and the legacy `memory:<scope>`, using the ambient run policy.
  - **Hidden-character stripping on write.**
  - **Provenance stamping.** It writes `_data_labels` and records reviews with `mark_reviewed` (`_reviewed`).
  - **Query truncation** at `max_query_chars`.
  - **`*_sync` wrappers.**
  - **Global singleton.**
- `Mem0Provider` wraps the synchronous mem0 `Memory` (run through `asyncio.to_thread`) with a `FilteredMemory` mixin. The mixin vetoes facts **before** they are written by overriding the private methods `_create_memory` and `_update_memory`. A seam tripwire raises `Mem0SeamError` if those methods change.
- `IntelligentMemoryClient` adds, through extra LLM calls:
  - importance scoring: a label is mapped to a score, blended into search ranking, and used for pruning;
  - time-decay re-ranking;
  - entity memories;
  - a merged user-profile document. It is stored with `infer=False` and the JSON lives in `metadata.profile_json`.

  It also contains `_extract_json`, a recovery parser for truncated LLM JSON.

### 1.2 Public API (exact `__all__`)

`continuum.session.__all__` (31 names):
`SessionClient`, `get_global_session_client`, `initialize_global_session_client`, `BaseSessionProvider`, `create_provider`, `get_provider_class`, `list_providers`, `register_provider`, `SessionConfig`, `Session`, `SessionMetadata`, `SessionMessage`, `generate_session_id`, `SessionError`, `SessionConfigurationError`, `SessionNotEnabledError`, `SessionConnectionError`, `SessionNotFoundError`, `SessionNotCreatedError`, `SessionMessageLimitError`, `SessionOwnershipError`, `bind_principal`, `get_principal`, `set_principal`, `reset_principal`, `evaluate_ownership`, `OwnershipCheck`, `compute_session_id`, `legacy_session_id`.
Also public at module level and imported by other code and tests:
- `continuum.session.client.reset_global_session`
- `continuum.session.client._in_temporal_activity`, which tests patch
- `continuum.session.ownership.describe`, `MISMATCH`, `NO_PRINCIPAL`, `UNVERIFIABLE`, `OwnershipMode`
- `continuum.session.identity.HASHED_PREFIX`, `derive_plaintext_key`, `hash_key`
- `continuum.session.types.ChatMessage`, a re-export of `continuum.llm.types.ChatMessage`

`continuum.session.providers.__all__`: `BaseSessionProvider`, `PROVIDER_REGISTRY`, `register_provider`, `get_provider_class`, `create_provider`, `list_providers`, `is_redis_available`, `MemorySessionProvider`, `RedisSessionProvider`.

`continuum.memory.__all__` (31 names): `MemoryClient`, `get_global_memory_client`, `initialize_global_memory`, `IntelligentMemoryClient`, `IntelligenceConfig`, `MemoryConfig`, `MemoryScope`, `MemoryIsolationLevel`, `ScopeDefinition`, `register_scope`, `get_scope_definition`, `list_scopes`, `is_scope_registered`, `MemoryEntry`, `MemorySearchResult`, `MemoryAddResult`, `MemoryMetadata`, `MemoryFilter`, `MemoryError`, `MemoryConfigurationError`, `MemoryNotEnabledError`, `MemoryConnectionError`, `MemorySearchError`, `MemoryAddError`, `MemoryDeleteError`, `MemoryUpdateError`, `MemoryIdentifierError`, `BaseMemoryProvider`, `register_provider`, `get_provider_class`, `create_provider`, `list_providers`.
Also public at module level and used elsewhere:
- `continuum.memory.types.PROVENANCE_LABELS_KEY`, `REVIEWED_KEY`. These are used by `agent/execution/message_builder.py` and `agent/services/memory_service.py`.
- `continuum.memory.client.reset_global_memory` and `_strip_hidden_from_messages`.

`continuum.memory.providers.__all__`: `BaseMemoryProvider`, `PROVIDER_REGISTRY`, `register_provider`, `get_provider_class`, `create_provider`, `list_providers`, `is_mem0_available`, `Mem0Provider`.
`continuum.memory.providers.filtered_memory` has no `__all__`. Its public names are `PreStoreFilter`, `Mem0SeamError`, `assert_mem0_seam_intact`, `use_pre_store_filter`, `FilteredMemory`, `build_filtered_memory_class`, and `_FILTER_ATTR`, `_EXPECTED` and `_allowed`, which tests use.

TS naming rule: export camelCase functions (`getPrincipal`, `computeSessionId`, …) **and** keep the snake_case-to-camelCase mapping in a table in `packages/session/README.md`. Class names stay unchanged. Config objects keep their **snake_case field names** (`SessionConfig.redis_host`, …) so that env and admin config map one to one with Python. The wire JSON is snake_case in every case.

### 1.3 Internal dependencies on other groups (by module; the owning group is wherever that module is planned)

| Used here | From module | Used by |
|---|---|---|
| `settings` (env-backed config singleton) | `continuum.config` | session/config, memory/config, redis provider `close()` (`shared_services_enabled`), intelligence (`default_llm_model`, `default_llm_max_tokens`, `smart_gateway_url/api_key`) |
| `ChatMessage` (+ `ToolCall`, `FunctionCall`) | `continuum.llm.types` | session/types, base, client, providers |
| `LLMConfig`, container `llm_client.chat(messages, config, auto_session=False)` | `continuum.llm.config`, `continuum.core.container` | intelligence |
| `strip_hidden_chars` | `continuum.llm.untrusted_content` | memory/client |
| `validate_user_id`, `validate_conversation_id` (raise `InvalidIdentifierError`) | `continuum.utils.sanitization` | session/identity |
| `redact_dict` | `continuum.utils.secrets` | mem0 provider |
| `enforce_credential`, `MIN_OFFLINE_SECRET_LENGTH` (=32) | `continuum.security.secrets_guard` | session/config |
| `resolve_active_policy`, `PolicyStore.check(subjects, resource) -> decision{allowed, policy_name}` | `continuum.security.policy_context`, `continuum.security.policy` | memory/client |
| `InsecureConfigurationError`, `OrchestratorError`, `ErrorCategory`, `ErrorSeverity` | `continuum.exceptions` | session client/redis, memory/exceptions |
| `MemoryAccessDeniedError` (lazy import, circular) | `continuum.agent.exceptions` | memory/client, session/client |
| `get_logger`, `log_id`, `log_content` | `continuum.logging` | all |
| `observe(name, capture_output)` decorator | `continuum.observability.decorators` | session client, redis provider, mem0 provider |
| `report_error(e, context=, user_id=, metadata=)` | `continuum.observability.error_reporter` | session client, mem0 |
| `get_metrics_collector().record_metric / increment` | `continuum.observability.metrics` | session client |
| `BackgroundTaskRegistry.spawn(coro, label=) -> Task or None` | `continuum.core.background_tasks` | session client |
| `get_container()` (`.memory_client`, `.background_tasks`, `.llm_client`) | `continuum.core.container` | session client, intelligence |
| `RedisConnector(config).build_client()`, `.pool` | `continuum.connectors.redis` | redis provider |
| `VectorStoreConnector(memory_config).to_mem0_block()` | `continuum.connectors.vector_store` | memory/config |
| `temporalio.activity.in_activity()` (optional) | external | session client |

### 1.4 Who depends on this group

- `continuum/__init__.py` re-exports both public APIs.
- `agent/runner.py` uses `SessionClient`, `MemoryClient`, `SessionNotCreatedError` and friends.
- `agent/services/session_service.py` uses `SessionNotFoundError` and `SessionOwnershipError`.
- `agent/services/memory_service.py` and `agent/execution/message_builder.py` use `PROVENANCE_LABELS_KEY` and `SessionNotFoundError`.
- `core/container.py` builds both clients, holds `BaseSessionProvider`, and calls `reset_global_*`.
- `core/lifecycle.py` calls `initialize_global_*` and `get_global_*`.
- `connectors/redis.py` uses `SessionConfig`; `connectors/vector_store.py` uses `MemoryConfig`. This is a **circular package edge**: the connectors read the config shape and the config calls the connectors. In TS, the connectors depend only on a structural **interface** (`RedisConnectionSettings`, `VectorStoreSettings`) defined in the connectors package. `SessionConfig` and `MemoryConfig` satisfy those interfaces, so the import cycle goes away.
- `llm/client.py` (`achat(session_id=…)`) reaches the session store through the container's `SessionClient`.

Port order implication: WP1, WP2 and WP3 must land before the agent and runner groups.

---

## 2. File-by-file table

Legend for difficulty: S < 150 lines and mechanical · M needs real translation · L has subtle concurrency, storage or security semantics · XL depends on a third-party library behaving the same way.

| python path | lines | purpose | target TS path | key classes/functions | Python-specific constructs → TS | external deps → JS | diff | notes/risks |
|---|---|---|---|---|---|---|---|---|
| session/\_\_init\_\_.py | 96 | Public barrel for the session API | packages/session/src/index.ts | re-exports (31) | `__all__` → named `export {}`; module docstring → package README | — | S | Also export `resetGlobalSession` from `./client`. Do **not** re-export `RedisSessionProvider` from the core package; it lives in `@shyftlabs/continuum-session-redis`. |
| session/base.py | 189 | Abstract provider contract | packages/session/src/base.ts | `BaseSessionProvider` (8 abstract async methods + `provider_name`, `is_initialized` props + `__aenter__/__aexit__`) | ABC/`@abstractmethod` → `abstract class` with `abstract` methods; `@property @abstractmethod` → `abstract get providerName(): string`; async ctx manager → `[Symbol.asyncDispose]()` calling `close()` (TS 5.2 `await using`) | — | S | Keep the **positional** argument order of `getOrCreateSession(sessionId?, userId?, conversationId?)`, `addMessage(sessionId, message, {metadata}?)` and `getMessages(sessionId, limit?)`. `updateSessionMetadata` must refresh the TTL on both keys. |
| session/types.py | 128 | Session data models and their serialization | packages/session/src/types.ts | `SessionMetadata`, `Session`, `SessionMessage` (each with `to_dict` and `from_dict`), `generate_session_id` | pydantic `BaseModel` → zod schema + `class` with `toDict()` / `static fromDict()`; `datetime` → `Date` plus a Python-isoformat helper; `uuid.uuid4()` → `crypto.randomUUID()` | pydantic→zod | M | Byte-exact `to_dict` key order and isoformat (§3.2). `SessionMessage.fromDict` throws `ValueError`-equivalent `"SessionMessage is missing a valid 'timestamp' field: got {repr}"`. `Session.fromDict` accepts messages as dict or ChatMessage. Metadata objects are **mutable** (the client and providers assign `last_accessed_at` and `message_count`), so use plain classes, not frozen objects. |
| session/exceptions.py | 101 | Session error hierarchy | packages/session/src/exceptions.ts | `SessionError(message, session_id?, original_error?)` + 7 subclasses; `SessionMessageLimitError` adds `current_count`, `max_messages` | `Exception` subclasses → `class X extends SessionError`, set `this.name`; `original_error` → `originalError` and `cause` | — | S | Fields: `sessionId`, `originalError`, `currentCount`, `maxMessages`. Keep `instanceof` working; target ES2022 so `extends Error` is correct. |
| session/identity.py | 130 | Deterministic and HMAC session-id derivation | packages/session/src/identity.ts | `HASHED_PREFIX="s_"`, `_DIGEST_CHARS=32`, `derive_plaintext_key`, `hash_key`, `compute_session_id`, `legacy_session_id` | `hmac.new(...sha256).hexdigest()` → `bytesToHex(hmac(sha256, utf8(secret), utf8(key)))` from `@noble/hashes` (synchronous everywhere; avoids async WebCrypto) | hashlib/hmac → `@noble/hashes/hmac`, `/sha256`, `/utils` | M | Must stay byte-identical to Python (golden vectors in §5). Validation goes through `validateUserId` / `validateConversationId` from the utils package. An explicit `session_id` is returned **unvalidated**. A conversation id with no user id produces a random UUID (known bug SESS-104, kept). |
| session/ownership.py | 161 | Pure ownership decision | packages/session/src/ownership.ts | `OwnershipMode`, `MISMATCH/NO_PRINCIPAL/UNVERIFIABLE`, `OwnershipCheck{allowed, problem, clean}`, `evaluate_ownership(*, …)`, `_find_problem`, `describe(problem, session_id)` | frozen dataclass → `class OwnershipCheck { readonly allowed; readonly problem: string or null; get clean() }` + `Object.freeze(this)`; keyword-only args → single options object; `Literal` → string union; `{session_id!r}` → `pyRepr()` | — | S | Rule order is security-critical (§3.5). The message text must be exact. |
| session/principal.py | 81 | Context-bound caller identity | packages/session/src/principal.ts | `_principal` ContextVar (name `continuum_session_principal`, default None), `get_principal`, `set_principal → Token`, `reset_principal(token)`, `bind_principal` contextmanager | ContextVar → `AsyncLocalStorage<{principal: string or null}>`; `with bind_principal(p):` → `bindPrincipal(p, fn)` returning `fn()`'s result via `als.run`; Token → `{prev: Store or undefined}` and reset → `als.enterWith(prev)` | contextvars → `node:async_hooks` AsyncLocalStorage (also Bun, Deno, CF Workers `nodejs_compat`) | M | Must be a **separate** ALS instance from the telemetry user_id store (docstring rationale). See §4.2 for browser and edge fallback and the `enterWith` caveats. |
| session/config.py | 332 | Session settings + validation | packages/session/src/config.ts | `SessionConfig` (21 fields), `_enforce_connection_floor`, `_validate_session_id_secret`, `active_session_id_secret`, `is_configured`, `get_redis_url`, `_MIN_REDIS_CONNECTIONS=10` | pydantic `Field(default_factory=lambda: settings.x)` → zod object whose `.default(() => settings.x)` reads settings **at construction time** (not at import); `field_validator` → `.transform(v => Math.max(v, 10))`; `model_validator(mode="after")` → `.superRefine` or an explicit post-parse function that **throws `SessionConfigurationError`** (not a ZodError); `@property` → getter | pydantic → zod | M | Construct with `new SessionConfig(partial?)` (class wrapping a zod parse) so `config.active_session_id_secret` and its methods exist. The missing-secret check comes **before** `enforce_credential`, and the `CONTINUUM_ALLOW_INSECURE` escape hatch does not apply to it. `is_configured` throws a plain `Error` (ValueError) for an unknown provider, **including `'memory'`**; the client checks `provider === "memory"` before calling `is_configured`. |
| session/client.py | 1326 | High-level session API: lazy provider resolve, fallback, ownership, long-term-memory write | packages/session/src/client.ts | `_in_temporal_activity`, `SessionClient` (ctor, `provider`, `config`, `_resolve_memory_client`, `memory_client`, `background_tasks`, `is_enabled`, `persistence_degraded`, `set_provider`, `_aprovider`, `_resolve_provider`, `_fallback_or_fail`, `_make_memory_fallback`, `_emit_degraded_metric`, `_degrade_to_memory`, `_ownership_check_applies`, `_stored_owner`, `_require_ownership`, `_emit_ownership_metric`, `_call`, `_initialize_provider`, `initialize`, `_ensure_enabled`, `get_or_create_session`, `add_message`, `_store_in_memory`, `get_conversation_history`, `get_relevant_memories`, `clear_session`, `delete_session`, `get_session_metadata`, `update_session_metadata`), `initialize_global_session_client`, `get_global_session_client`, `reset_global_session` | `threading.Lock` → none needed (one JS thread; global init is synchronous); `asyncio.Lock` double-checked resolve → memoised `this.#resolving: Promise<Provider> or null` (clear it on rejection so the next call retries, same as a Python exception leaving `_provider_resolved=False`); `getattr(provider, method)(*args, **kwargs)` → `_call<K extends keyof Provider>(method: K, ...args)` with **positional** args; `getattr(p,"aping",None)` → `typeof p.aping === "function"`; `isinstance(x, MemorySessionProvider)` → `instanceof`; `@observe` → `observe("session_get_or_create", fn, {captureOutput:true})` wrapping each public method; `registry.spawn(coro)` → `registry.spawn(() => this._storeInMemory(...), {label})` (pass a thunk; JS promises start eagerly, see §4.3); lazy `from temporalio import activity` → see §4.4; lazy import of `MemoryAccessDeniedError` → normal import from the agent package if there is no cycle, else check `err.name === "MemoryAccessDeniedError"` | temporalio → `@temporalio/activity` (optional, via `createRequire` / `import.meta.resolve` probe) | XL | Largest file. Exception wrapping differs **per method** (§3.6). `_call` degrade-and-retry rules. Background write label is `mem-write:{session_id[:8]}`. Log lines contain emoji; keep the text the same for log-scraping parity. `pre_store_filter` and `on_stored` are **synchronous** callables in Python. In TS accept `(facts: string[]) => string[] or Promise<string[]>` and `await` the result; document it. Expose `_inTemporalActivity` through an `internals` object so `vi.spyOn(internals, "inTemporalActivity")` works (ESM bindings cannot be patched). |
| session/providers/\_\_init\_\_.py | 118 | Session provider registry | packages/session/src/providers/index.ts | `PROVIDER_REGISTRY`, `register_provider`, `get_provider_class`, `create_provider`, `list_providers`, `is_redis_available`; registers `memory` always and `redis` when importable | `try: import … except ImportError` → the redis provider ships in a separate package that **self-registers on import** (`import "@shyftlabs/continuum-session-redis/register"`). Also add `async loadProvider(name)` which, for `"redis"`, does `await import("@shyftlabs/continuum-session-redis")` and turns a module-not-found error into the "unavailable" path | redis → ioredis (separate pkg) | S | Error text: `Unknown session provider: {name}. Available providers: {comma list or 'none'}`. `isRedisAvailable()` returns whether `"redis"` is in the registry. Registry is a module-level `Map` (insertion order matters: `available[0]` is the fallback in `_initialize_provider`, and `memory` is registered first). |
| session/providers/memory.py | 252 | Process-local fallback provider | packages/session/src/providers/memory.ts | `MemorySessionProvider` (`initialize`, `_compute_session_id`, `_migrate_legacy_session`, all base methods) | `threading.Lock` → none, as long as **no `await` happens inside a critical section** (keep each method body synchronous, then `return`); dict store → `Map<string, {metadata: SessionMetadata, messages: SessionMessage[]}>`; `del messages[:n]` → `messages.splice(0, n)` | — | M | `get_session_metadata` returns the **live** metadata object, not a copy, after setting `message_count`. `clear_session` and `delete_session` always return true. `close()` clears the store and sets `_initialized=false`. The constructor ignores `auto_initialize`. `is_initialized` is `config.enabled && _initialized`. The operations do **not** check enabled. |
| session/providers/redis.py | 852 | Redis-backed provider | packages/session-redis/src/redis-provider.ts (+ `register.ts`) | `RedisSessionProvider` (`initialize`, `aping`, `last_probe_error`, `_ensure_enabled`, `_get_session_key`, `_get_metadata_key`, `_compute_session_id`, `_migrate_legacy_session`, `get_or_create_session`, `add_message`, `get_messages`, `get_session_metadata`, `update_session_metadata`, `clear_session`, `delete_session`, `close`) | `async with redis.pipeline(transaction=True) as pipe: ...; await pipe.execute()` → `await redis.multi().set(k, v, "EX", ttl).expire(k2, ttl).exec()`, then check each `[err, res]` tuple and throw the first error; `set(..., ex=, nx=True)` → `set(k, v, "EX", ttl, "NX")`, which returns `"OK"` or `null`; `results[0]` of RPUSH → `exec()[0][1]`; `json.dumps` → `pyJsonDumps` (§3.2); `@observe(name=…)` → HOF wrap; `from continuum.config import settings` inside `close()` → read settings lazily | redis.asyncio → `ioredis` (client built by `RedisConnector` from the connectors package). Edge: `@upstash/redis` REST client; its `multi()` API returns plain results | L | The order of Redis commands and the use of MULTI must match (§3.3). `InsecureConfigurationError` must propagate from both `initialize()` and `aping()`. `aping` never throws otherwise and records `"{ErrorName}: {message}"` in `last_probe_error`. Corrupt metadata in `add_message` → `SessionConnectionError("Corrupt session metadata for session: {id}")`. `close()` is a no-op when `settings.shared_services_enabled` is true (the **default is true**). It closes the pool first, then the client (with ioredis, `quit()` / `disconnect()` once). |
| memory/\_\_init\_\_.py | 175 | Public barrel for the memory API; silences mem0 loggers | packages/memory/src/index.ts | re-exports (31) | `logging.getLogger("mem0.utils.spacy_models").setLevel(ERROR)` → no equivalent needed (mem0 TS prints no spaCy/fastembed warnings). Leave a comment. | — | S | Also export `PROVENANCE_LABELS_KEY`, `REVIEWED_KEY`, `resetGlobalMemory`, `MemoryNotFoundError` (new, §4.9). |
| memory/base.py | 344 | Abstract memory provider contract | packages/memory/src/base.ts | `BaseMemoryProvider`: async `add, search, get, get_all, delete, delete_all, update, history, reset, close`; sync `*_sync` ×9; `provider_name`, `is_initialized`; async ctx manager | ABC → abstract class; keyword-only args → options object (`add(messages, {user_id, agent_id, conversation_id, metadata, custom_prompt, infer=true, pre_store_filter})`); sync variants → **dropped** (§4.1) | — | S | `update(memory_id, data, {custom_prompt, metadata})`: metadata **replaces** the row metadata. `pre_store_filter` must be declared in the options type. The gate-support check works differently in TS (see the client row). |
| memory/types.py | 245 | Memory data models + provenance keys | packages/memory/src/types.ts | `PROVENANCE_LABELS_KEY="_data_labels"`, `REVIEWED_KEY="_reviewed"`, `MemoryMetadata.to_dict`, `MemoryEntry.to_dict/from_mem0_result`, `MemorySearchResult.from_mem0_response/get_memory_strings/get_top_k`, `MemoryAddResult.from_mem0_response` (+ `suppressed`), `MemoryFilter.to_mem0_filter` | pydantic → zod + classes; `datetime or None` fields that mem0 returns as **strings** (pydantic coerces an ISO str to datetime) → keep `Date or string or null` and coerce with a lenient parser; `sorted(..., key=score or 0, reverse=True)` → stable `toSorted((a,b)=>(b.score??0)-(a.score??0))` (Python sort is stable, so keep stability) | — | M | `from_mem0_result` maps `run_id` → `conversation_id` and forces non-dict metadata to `{}`. In TS also accept mem0-TS camelCase keys (`runId`, `userId`, `agentId`, `createdAt`, `updatedAt`) (§4.6). `MemoryAddResult.from_mem0_response(str)` → `{message: str}`. A missing message defaults to `"Memory added successfully"`. |
| memory/exceptions.py | 206 | Memory error hierarchy (OrchestratorError based) | packages/memory/src/exceptions.ts | `MemoryError` + 8 subclasses with `default_message/default_error_code/default_category/default_severity` and context kwargs (`config_key`, `vector_store`, `host`, `query`, `memory_id`, `required_identifier`, `isolation_level`) | class attrs → `static override defaultMessage = …` read by the base `OrchestratorError` constructor (core exceptions package); `**kwargs` → options object `{context, originalError, ...}` | — | S | Codes: MEMORY_ERROR, MEMORY_CONFIG_ERROR, MEMORY_NOT_ENABLED, MEMORY_CONNECTION_ERROR, MEMORY_SEARCH_ERROR, MEMORY_ADD_ERROR, MEMORY_DELETE_ERROR, MEMORY_UPDATE_ERROR, MEMORY_IDENTIFIER_ERROR. Categories and severities are in §3.7. Name clash: Python shadows the builtin `MemoryError`. In TS export `MemoryError` plus the alias `ContinuumMemoryError`. |
| memory/scopes.py | 586 | Scope registry + `MemoryScope` value object | packages/memory/src/scopes.ts | `ScopeDefinition`, `_SCOPE_REGISTRY` (shared/user/agent/conversation), `register_scope`, `get_scope_definition`, `list_scopes`, `is_scope_registered`, `MemoryIsolationLevel` (str Enum), `MemoryScope` (`shared/user/agent/conversation/from_isolation_mode/from_identifiers/to_identifiers/to_dict/get_primary_identifier/to_metadata/validate_for_mode/is_empty/__repr__/__str__`) | `@dataclass` → class with ctor options; `str, Enum` → `const MemoryIsolationLevel = {SHARED:"shared",…} as const` + type union (accept either); `**custom_ids` → `customIds?: Record<string,string>` options field; `getattr(self, field)` → index into a known-key map; `__repr__` / `__str__` → `toString()` + `[Symbol.for("nodejs.util.inspect.custom")]`; `tuple[bool, str or None]` → `[boolean, string or null]` | — | M | `from_isolation_mode` short-circuits on `default_identifier` before validating. Python uses truthiness checks, so the empty string `""` counts as missing. `__str__` prints a Python dict repr (`MemoryScope({'user_id': 'u1'})`); port it with `pyRepr` for parity (it shows up in logs only). |
| memory/config.py | 524 | Memory settings + mem0 config builder | packages/memory/src/config.ts | `_OPENAI_FAMILY_PREFIXES`, `_gateway_memory_model`, `_secure_fallback_history_dir`, `MemoryConfig` (23 fields), `is_configured`, `_get_embedder_api_key`, `_build_llm_config`, `_build_embedder_config`, `to_mem0_config` | pydantic defaults from settings → zod `.default(()=>settings.x)`; `os.environ.get` → `process.env` behind an `env()` helper (Deno: `Deno.env.get`; edge: injected); `os.path.expanduser` → replace leading `~` with `os.homedir()`; `tempfile.gettempdir()/os.getuid()/lstat/S_ISLNK/st_mode&0o077` → `os.tmpdir()`, `process.getuid?.()`, `fs.mkdirSync(p,{mode:0o700,recursive:false})` (ignore EEXIST), `fs.lstatSync(p)`, `isSymbolicLink()`, `isDirectory()`, `.uid`, `.mode & 0o077`; `Path.parent.mkdir(parents=True)` → `fs.mkdirSync(dirname, {recursive:true})`; `str.removeprefix` → slice; `startswith(tuple)` → `.some()` | `os/stat/tempfile/pathlib` → `node:os`, `node:fs`, `node:path` (Node-only code path, guarded) | M | `to_mem0_config()` must produce the **same Python-shaped dict** (snake_case, `"version": "v1.1"`). A separate `toMem0TsConfig()` in the mem0 package translates it (§4.6). Embedder model normalisation (`openai/` prefix rules) is covered by `test_embedder_model_normalization.py`. `custom_config` is merged last with a shallow `update`. `_secure_fallback_history_dir` is skipped on Windows (no getuid). |
| memory/client.py | 946 | High-level long-term memory API with policy and provenance | packages/memory/src/client.ts | `_strip_hidden_from_messages`, `MemoryClient` (`_initialize_provider`, `config`, `provider`, `is_enabled`, `_enforce_memory_policy`, `_provider_supports_gate`, `_ensure_enabled`, `_run_sync`, `_build_scope`, `add`, `search`, `get`, `get_all`, `delete`, `delete_all`, `update`, `mark_reviewed`, `history`, `reset`, `close`, ctx manager, 9×`*_sync`), `initialize_global_memory`, `get_global_memory_client`, `reset_global_memory` | `inspect.signature(self._provider.add).parameters` contains `"pre_store_filter"` → TS cannot inspect parameters, so use an explicit capability flag `provider.supportsPreStoreFilter === true` declared by the provider. Providers that do not declare it keep the warn-once behaviour; `_run_sync` (thread + `contextvars.copy_context`) → **removed** together with the `*_sync` methods (§4.1); `TypeVar T` → generics; `isinstance(cleared, list or tuple)` → `Array.isArray`; `{**item, "content": …}` → spread copy | — | L | Policy resource strings, the subject list, and the order of checks (§3.8). Provenance stamp is copied, not mutated, and `sorted()` is a code-point sort (JS `.sort()` with no comparator sorts UTF-16 code units; this differs only for astral characters, so use a code-point comparator). The shared-isolation warning is logged once per instance. `update()` forwards `metadata` **only when not null or undefined**. `mark_reviewed` raises `MemoryNotFoundError` (§4.9). `search` truncation uses `query[:n]`, which counts **code points**; JS `slice` counts UTF-16 units, so use `Array.from(query).slice(0,n).join("")`. |
| memory/intelligence.py | 938 | Scoring, decay, entities and user profiles on top of `MemoryClient` | packages/memory/src/intelligence.ts | `_PROFILE_KEYS`, `IntelligenceConfig` (13 fields), `IntelligentMemoryClient` (`add`, `search`, `search_entities`, `get_user_profile`, `prune`, `_rerank`, `_time_decay`, `_score_importance`, `_extract_and_store_entities`, `_update_user_profile`, `_passes_filter`, `_get_llm`, `_get_default_model`, `_extract_json`, `_to_text`) | dataclass → class with defaults; `super().add(...)` → `super.add(...)`; `re.search(rf"\b{key}\b")` → `new RegExp(\`\\b${key}\\b\`)` (ASCII keys, same semantics); `asyncio.sleep(1.5)` → `await internals.sleep(1500)` (injectable for tests); `(now - stored).days` → `Math.floor((now - stored) / 86_400_000)` (Python floors toward −∞, so this matches for negative ages too); `json.loads` → `JSON.parse` (Python accepts `NaN`/`Infinity`; ignore); `str(p)` → `pyStr(p)` | — | L | `_extract_json` is a hand-written recovery parser and must give the same output for every case. Port it line for line and reuse Python's own test cases. The three LLM prompts must be **byte-identical**: the text is copied verbatim and `text[:500]` / `text[:800]` slice by code points. The dedupe in `_update_user_profile` uses `item not in seen` with hashable items; list values that are dicts would raise `TypeError` in Python. In TS use a `Set` keyed on `JSON.stringify` for objects (document the divergence). |
| memory/providers/\_\_init\_\_.py | 111 | Memory provider registry | packages/memory/src/providers/index.ts | `PROVIDER_REGISTRY`, `register_provider`, `get_provider_class`, `create_provider`, `list_providers`, `is_mem0_available` | optional import → `@shyftlabs/continuum-memory-mem0` self-registers (`import "@shyftlabs/continuum-memory-mem0/register"`), and `MemoryClient.create()` (async factory) tries `await import("@shyftlabs/continuum-memory-mem0")` first | mem0ai → separate pkg | S | Error text: `Unknown memory provider: {name}. Available providers: {list or 'none'}`. |
| memory/providers/filtered_memory.py | 235 | Pre-write veto gate inside mem0 | packages/memory-mem0/src/filtered-memory.ts | `PreStoreFilter`, `_FILTER_ATTR="_continuum_active_filter"`, `Mem0SeamError`, `_EXPECTED`, `assert_mem0_seam_intact`, `use_pre_store_filter` (ctxmgr yielding the suppressed list), `_allowed`, `FilteredMemory` mixin (`_create_memory`, `_update_memory`), `build_filtered_memory_class` | mixin + `type("GatedMemory", (FilteredMemory, Memory), {})` → `class GatedMemory extends Memory { override async createMemory(...) }` (mem0 TS methods are TS-`private`, not `#private`, so a JS subclass override works; cast through `any`); `inspect.signature` seam check → check `typeof Memory.prototype.<name> === "function"` **and** `Memory.prototype.<name>.length >= expected arity`; the instance attribute + `threading.Lock` (needed because a ContextVar does not cross mem0's ThreadPoolExecutor) → **AsyncLocalStorage<{filter, suppressed}>**, which does follow mem0-TS's async calls (no thread pool), so no lock is needed; contextmanager → `usePreStoreFilter(memory, filter, fn)` | mem0 private API → mem0ai/oss private methods (**names unverified**, §4.6) | XL | This depends on mem0-TS internals. The work package includes a spike that pins the exact `mem0ai` version and records which method or methods all writes go through (e.g. `createMemory`, `updateMemory`). If no such method exists, the gate degrades to `supportsPreStoreFilter=false`, and the delete-after-write fallback in `SessionClient` takes over, as Python's docstring requires. Semantics: membership check, not truthiness; a filter that throws fails closed; texts are never logged. |
| memory/providers/mem0.py | 816 | mem0 provider (Qdrant/Milvus) | packages/memory-mem0/src/mem0-provider.ts | `MEM0_AVAILABLE`, `_loggable_config`, `Mem0Provider` (`_initialize`, `_patch_milvus_strong_consistency`, `_flush_milvus`, `_ensure_initialized`, `_build_identifiers`, async `add/search/get/get_all/delete/delete_all/update/history/reset/close`, 9×`*_sync`) | `asyncio.to_thread(self._sync_memory.x, **kw)` → `await this.memory.x(...)` (mem0 TS is natively async); `types.MethodType` monkey-patch of `vector_store.list` → our own Milvus `VectorStore` adapter passes `consistency_level: "Strong"` (§4.6); `@observe` → HOF on `add` and `search` only; kwargs → mem0-TS option objects (`{userId, agentId, runId, metadata, infer, prompt?}`) | mem0ai → `mem0ai/oss` `Memory`; pymilvus → `@zilliz/milvus2-sdk-node`; qdrant → mem0-TS built-in qdrant (`@qdrant/js-client-rest`) | XL | Every async method **swallows** errors and returns a neutral value: add → `MemoryAddResult("Memory operation failed")`, search → empty result with `total_results=0`, get → null, get_all → [], delete/delete_all/reset → false, history → []. The **exceptions** are `update`, which throws `MemoryUpdateError` (including when the result is None: `"mem0.update() returned None"`), and init, which throws `MemoryConfigurationError("Failed to initialize mem0: …", config_key="mem0")`. `_ensure_initialized` throws `MemoryConfigurationError("Mem0Provider not initialized. Check configuration and ensure memory is enabled.")`. Declare `supportsPreStoreFilter = true` only when the WP4 spike confirms the seam. `delete` returns true whenever mem0 does not throw. |

**Python lines covered: 8,892 in 23 files.**

---

## 3. Behaviour that must be preserved exactly

### 3.1 Env vars / settings keys and defaults (read through `continuum.config.settings`)

| SessionConfig field | settings key / env | default |
|---|---|---|
| provider | (none; field default) | `"redis"` (docs mention `SESSION_PROVIDER` but settings has no such key; keep the field default) |
| enabled | `SESSION_ENABLED` | `true` |
| redis_host / redis_port | `SESSION_REDIS_HOST` / `SESSION_REDIS_PORT` | `"localhost"` / `6380` |
| redis_password | `SESSION_REDIS_PASSWORD` | `None` |
| redis_db | `SESSION_REDIS_DB` | `0` |
| redis_ssl | `SESSION_REDIS_SSL` | `false` |
| redis_ssl_cert_reqs | `SESSION_REDIS_SSL_CERT_REQS` | `None` (verifying); `'none'` disables verification → ioredis `tls: {rejectUnauthorized:false}` |
| redis_ssl_ca_certs | `SESSION_REDIS_SSL_CA_CERTS` | `None` → system CAs; a path → `tls.ca = fs.readFileSync(path)` |
| redis_max_connections | `SESSION_REDIS_MAX_CONNECTIONS` | `10`, floored to 10 (ioredis is one multiplexed connection; the value is kept for config parity and used by the Cluster/pool option, if any) |
| ttl_seconds | `SESSION_TTL_SECONDS` | `604800` |
| max_messages | `SESSION_MAX_MESSAGES` | `1000` |
| key_prefix | `SESSION_KEY_PREFIX` | `"orchestrator:session"` |
| message_limit_strategy | field only | `"sliding_window"` (`"error"` alternative) |
| sliding_window_trim_count | field only | `100` |
| fallback_mode | `SESSION_FALLBACK_MODE` | `"degrade"` (`"fail"`) |
| memory_write_mode | `SESSION_MEMORY_WRITE_MODE` | `"background"` (`"sync"`) |
| strict_sessions | field only | `false` |
| session_ownership | `SESSION_OWNERSHIP` | `"enforce"` (field docstring says enforce default; settings default is `"enforce"`) |
| require_principal | `SESSION_REQUIRE_PRINCIPAL` | `false` |
| hash_session_ids | `SESSION_HASH_IDS` | `false` |
| session_id_secret | `SESSION_ID_SECRET` | `None`; when hashing is on it must be non-blank and pass `enforce_credential(service="Session id hashing", env_var="SESSION_ID_SECRET", min_length=32)` |
| (redis close) | `SHARED_SERVICES_ENABLED` | `true` → `close()` does not close the connection |

| MemoryConfig field | settings key / env | default |
|---|---|---|
| provider | field | `"mem0"` |
| enabled | `MEMORY_ENABLED` | `true` |
| vector_store_provider | `VECTOR_STORE_PROVIDER` | `"milvus"` |
| qdrant_host/port/api_key/collection | `QDRANT_*` | `localhost` / `6333` / None / `orchestrator_memories` |
| milvus_host/port/uri/token/collection | `MILVUS_*` | `localhost` / `19530` / None / None / `orchestrator_memories` |
| memory_llm_model / temperature | `MEMORY_LLM_MODEL` / `MEMORY_LLM_TEMPERATURE` | `gpt-4o-mini` / `0.1` |
| embedder_provider/model/dims | `EMBEDDER_PROVIDER` / `EMBEDDER_MODEL` / `EMBEDDING_DIMS` | `openai` / `text-embedding-3-small` / `1536` |
| embedder_api_key / api_base | `EMBEDDER_API_KEY` / `EMBEDDER_API_BASE` | None / None |
| history_db_path | `MEMORY_HISTORY_DB_PATH` | `~/.orchestrator/memory_history.db` |
| memory_isolation | `MEMORY_ISOLATION` | `user` |
| search_limit | `MEMORY_SEARCH_LIMIT` | `5` |
| max_query_chars | `MEMORY_MAX_QUERY_CHARS` | `8000` (None disables) |
| reranker_enabled | field | `false` (→ `{"reranker":{"provider":"cohere","config":{}}}`) |
| custom_config | field | `{}` merged last |

Raw `process.env` reads (not settings) in memory/config:
- `OPENAI_API_KEY`
- `AZURE_API_KEY` and `AZURE_OPENAI_API_KEY`
- `HUGGINGFACE_API_KEY`, `HF_TOKEN` and `HF_API_KEY`
- `COHERE_API_KEY`
- `GEMINI_API_KEY` and `GOOGLE_API_KEY`
- `GOOGLE_APPLICATION_CREDENTIALS`
- `AZURE_API_VERSION` (default `2024-02-15-preview`)
- `OLLAMA_HOST` (default `http://localhost:11434`)
- `VERTEX_PROJECT`, falling back to `GOOGLE_PROJECT`
- `VERTEX_LOCATION` (default `us-central1`)
- `ANTHROPIC_API_KEY`

Settings also used: `SMART_GATEWAY_URL` and `SMART_GATEWAY_API_KEY`. When both are set, the LLM block is `{"provider":"openai","config":{"model":"openai/<bare-or-gpt-4o-mini>","temperature",…,"api_key":gw_key,"openai_base_url":gw_url}}`. When `embedder_api_base` is set and `embedder_api_key` is not, the embedder key falls back to `smart_gateway_api_key`. Embedder-key priority: explicit key, then gateway key (only if api_base is set), then the provider env list in order, otherwise None. LLM model routing without the gateway: `gemini/` or `gemini-` → gemini (with the `gemini/` prefix stripped); a `claude` prefix → anthropic; anything else → openai.

`IntelligenceConfig` defaults:
- feature flags: entity, profiles, scoring and decay are all `true`
- weights: `0.6 / 0.3 / 0.1`
- `intelligence_model=None`, which means `settings.default_llm_model` (default `gpt-4o-mini`)
- `intelligence_temperature=0.1`
- `importance_max_tokens`, `profile_max_tokens` and `entity_max_tokens` are `None`, which means `settings.default_llm_max_tokens` (default 4096)
- `prune_threshold=0.15`

### 3.2 Wire/storage formats (must be byte-compatible so Python and TS share Redis sessions)

**Redis keys** (`key_prefix` default `orchestrator:session`):
- `{prefix}:{session_id}:metadata`: a STRING holding a JSON `SessionMetadata`, TTL `ttl_seconds`
- `{prefix}:{session_id}:messages`: a LIST, appended with RPUSH in chronological order, each element a JSON `SessionMessage`, TTL `ttl_seconds`

**SessionMetadata JSON**, keys in exactly this order:
`{"session_id": str, "user_id": str or null, "agent_id": str or null, "conversation_id": str or null, "created_at": iso, "last_accessed_at": iso, "message_count": int, "custom": {}}`

**SessionMessage JSON**: `{"message": ChatMessage.to_dict(), "timestamp": iso, "metadata": {}}`
`ChatMessage.to_dict()` writes the keys `role` (always), then `content`, `name`, `tool_calls` (list of `{"id","type":"function","function":{"name","arguments",...extras}}`), `tool_call_id` and `function_call`. Each optional key is written **only when it is not None**.

**Session ids:** see the identity rules in the table.
- With hashing: `"s_" + hex(HMAC_SHA256(key=utf8(secret), msg=utf8(plaintext)))[:32]`, lowercase hex.
- Golden vectors: generate them with Python's `hash_key("u:alice", "x"*32)` and `hash_key("c:conv-1:u:bob", <secret>)`, and commit them to `packages/session/test/fixtures/identity-vectors.json`.
- Plaintext forms: `c:{conversation_id}:u:{user_id}` or `u:{user_id}`, built after validation and normalisation by `validate_*` (which strips whitespace and similar; see the whitespace tests).
- Random form: lowercase hyphenated UUID4.

**Datetime format.** Python writes `datetime.now(UTC).isoformat()`, for example `2026-12-09T10:11:12.123456+00:00`. When microseconds == 0 Python **omits** the fraction (`2026-12-09T10:11:12+00:00`). TS writer `pyIsoformat(d: Date)`:
- produce `YYYY-MM-DDTHH:MM:SS.mmm000+00:00`;
- if `ms === 0`, emit no fraction.

TS reader `pyFromIsoformat(s)`:
- accept 0–6 fraction digits;
- accept `+HH:MM`, `Z`, or **no offset**. Python 3.11+ `fromisoformat` accepts all three, and a naive value stays naive. Interpret a naive value as UTC, because `datetime.now(UTC)` is what wrote it and `_time_decay` assumes UTC;
- never rely on `Date.parse` for strings without an offset (it would use local time).

The helper lives in the shared py-compat module of the core package; reference that and do not duplicate it.

**JSON encoding.** Python's `json.dumps` default:
- separators `", "` and `": "`;
- `ensure_ascii=True`, so every non-ASCII code unit is written as `\uXXXX` (surrogate pairs for astral characters, lowercase hex);
- dict insertion order;
- floats in repr form (`1.0` stays `1.0`; JS would print `1`);
- `NaN` and `Infinity` allowed.

TS writes Redis values through `pyJsonDumps()`, which matches all of this except float repr. For float repr, track which numbers are known floats (`importance`, `confidence`, `score`) and give them a `.0` suffix when they are integral. Session metadata and messages contain only ints and strings unless `custom` or `metadata` hold floats. Readers in both languages parse either format, so byte identity is *preferred* rather than required for interop. Make byte identity a test (§5, WP8) for ASCII payloads and the known-float fields.

**Memory (mem0) row metadata keys written by this group:**
- `session_id`, `_user_id`, `_agent_id` (written by SessionClient `_store_in_memory`)
- `_data_labels`: sorted `list[str]`, written only when the label set is non-empty
- `_reviewed`: `{"by": str, "at": iso, "cleared": sorted list}`
- `stored_at` (iso) and `importance` (float). Importance label map: `trivial 0.1`, `low 0.25`, `medium 0.5`, `high 0.8`, `critical 0.95`. Entities are stored with 0.8 and profiles with 1.0.
- `memory_type`: `"entity"` or `"user_profile"`
- `entity_name` and `entity_type`, plus the entity attributes flattened into the metadata
- `profile_json`: the JSON string from `json.dumps(updated)`; use `pyJsonDumps`, since Python and TS read the same rows

mem0's own payload keys are `user_id`, `agent_id` and `run_id` (= conversation_id), plus `hash`, `created_at` and `updated_at`.

**Entity memory text:** `Entity: {name} ({etype})`, followed by ` — {k: v, …}` when there are attributes. The separator is an em dash.

**Profile summary:** `User profile — ` followed by the parts joined with `"; "`:
- `works at X`
- `expertise: X`
- `preferences: a, b`
- `communication style: X`
- `recent topics: a, b`

If there are no parts, the summary is `User profile — updated`.

**Metric names:**
- `session_persistence_degraded`: gauge, 1.0 or 0.0
- `session_ownership_{problem}`: counter, where problem is `principal_mismatch`, `no_principal_bound` or `ownership_unverifiable`
- `session_ownership_refused`: counter

**Observe span names:**
- session client: `session_get_or_create`, `session_add_message`, `session_get_history`, `session_get_memories`, `session_clear`, `session_delete`, `session_get_metadata`, `session_update_metadata`
- redis provider: `session_provider_get_or_create`, `session_provider_add_message`, `session_provider_get_messages`, `session_provider_get_metadata`, `session_provider_update_metadata`, `session_provider_clear`, `session_provider_delete`
- mem0: `memory_add`, `memory_search`

All of them use `capture_output=True`.

**report_error contexts:**
- session client: `session_get_or_create`, `session_add_message`, `session_memory_storage`, `session_get_history`, `session_get_memories` (with `query[:100]` in the metadata), `session_clear`, `session_delete`, `session_get_metadata`, `session_update_metadata`
- mem0: `mem0_provider_init`, `memory_add`, `memory_search`, `memory_get`, `memory_get_all`, `memory_delete`, `memory_delete_all`, `memory_update`, `memory_history`, `memory_reset`

**Background task label:** `mem-write:{session_id[:8]}`, or `mem-write:none`.

### 3.3 Redis provider command sequences (order and atomicity)

- **get_or_create:**
  1. `_ensure_enabled` → `SessionNotEnabledError("Session operations require sessions to be enabled. Set SESSION_ENABLED=true in your environment.")`.
  2. Compute the id. `InvalidIdentifierError` propagates **before** the try block, so it is not wrapped.
  3. `GET meta`.
  4. If the result is empty and migration ran, `GET meta` again.
  5. If metadata exists: parse it, set `last_accessed_at=now`, and run `MULTI{SET meta json EX ttl; EXPIRE messages ttl}`.
  6. Otherwise build new metadata (user_id and conversation_id as **passed**, i.e. unvalidated raw values, agent_id=None, count 0) and run `SET meta json EX ttl NX`. If NX fails, run `MULTI{EXPIRE meta; EXPIRE messages}`.
  7. Errors other than `SessionNotEnabledError` / `SessionConnectionError` → `SessionConnectionError("Failed to get or create session: {e}", session_id=resolved, original_error=e)`.
- **legacy migration** (only when `active_session_id_secret` is set and legacy ≠ resolved):
  1. `EXISTS legacy_meta`.
  2. `RENAME legacy_meta → new_meta`. Any error → return false.
  3. If `EXISTS legacy_msgs`, `RENAME` it. Errors are swallowed.
  4. `GET new_meta`, rewrite `session_id`, then `SET … EX ttl`.
- **add_message:**
  1. `GET meta`. If missing → `SessionNotFoundError("Session not found: {id}")`.
  2. Parse. A JSON, type or missing-key error → `SessionConnectionError("Corrupt session metadata for session: {id}")`.
  3. `LLEN msgs`.
  4. If count ≥ max: with strategy `error` → `SessionMessageLimitError("Session message limit exceeded: {n} >= {max}", current_count, max_messages)`. Otherwise `LTRIM msgs trim_count -1` then `LLEN`.
  5. `MULTI{RPUSH msgs json; EXPIRE msgs ttl}`. The RPUSH result becomes `message_count`.
  6. `SET meta json EX ttl`. This is outside the MULTI.
  7. `SessionNotFoundError` and `SessionMessageLimitError` are re-raised. Everything else → `SessionConnectionError("Failed to add message to session: {e}")`.
- **get_messages:**
  1. `GET meta`. If missing → NotFound.
  2. `LRANGE msgs 0 -1`. Parse each element and skip malformed ones (JSON, type, key and value errors, including validation errors such as a bad role or a missing timestamp) with a warning.
  3. Apply the turn limit: when `limit && limit > 0`, take the last `limit*2` messages, then cut to the first `role=="user"` message. If there is no user message, the result is empty.
  4. Always run `MULTI{SET meta (last_accessed_at=now) EX ttl; EXPIRE msgs ttl}`, even when the list is empty.
  5. NotFound is re-raised. Other errors → `"Failed to get messages from session: {e}"`.
- **get_session_metadata:** `GET meta`. If missing, return None. Otherwise parse and set `message_count = LLEN msgs`. Errors → `"Failed to get session metadata: {e}"`. This method does **not** refresh the TTL.
- **update_session_metadata:** `EXISTS meta`. If it does not exist, return false. Otherwise run `MULTI{SET meta json EX ttl; EXPIRE msgs ttl}` and return true. Errors → `"Failed to update session metadata: {e}"`.
- **clear_session:** `GET meta`. If it exists, run `MULTI{DEL msgs; SET meta(count 0, last_accessed now) EX ttl}`. If not, run `DEL msgs`. Return true. Errors → `"Failed to clear session: {e}"`.
- **delete_session:** `DEL msgs meta` as one command with two keys. Return true. Errors → `"Failed to delete session: {e}"`.
- **Pipeline error semantics.** With redis-py `transaction=True`, `execute()` raises on the first failed command. ioredis `exec()` resolves to `[[err, res], …]`, or `null` if the transaction was aborted. Throw if any `err` is set, and treat `null` as an error.

### 3.4 MemorySessionProvider differences to keep

- It never raises connection errors.
- `add_message` and `get_messages` raise `SessionNotFoundError("Session not found: {id}")`.
- The trim uses the in-memory list (`del messages[:trim_count]`).
- The limit message is the same text as Redis but split differently in the source, so it is byte-identical: `Session message limit exceeded: {n} >= {max}`.
- Migration pops the legacy entry, mutates the stored metadata `session_id` and logs `"Migrated session to keyed id: %s"`.
- `update_session_metadata` **replaces** the stored metadata object.

### 3.5 Ownership

`_find_problem` order:
1. If `principal is None` and not `require_principal` → None.
2. If `unverifiable` → `ownership_unverifiable`.
3. If `stored_user_id is None` → None.
4. If `principal is None` → `no_principal_bound`.
5. If `principal != stored_user_id` → `principal_mismatch`.
6. Otherwise None.

`allowed = (problem is None) or mode != "enforce"`. `clean = allowed and problem is None`.

The client skips the check entirely (no store read) when the session id is empty or when there is no principal and `require_principal` is off. `_stored_owner`:
- returns `(None, True)` on any exception;
- returns `(None, persistence_degraded)` when the metadata is None;
- otherwise returns `(metadata.user_id, False)`.

It goes through `_call` directly, so `get_session_metadata` gating does not recurse. When an access is not clean, the client emits the metric. When the access is not allowed, it raises `SessionOwnershipError(describe(problem, session_id), session_id=…)`. Otherwise it logs at WARNING in audit mode and DEBUG in open mode:

`Session ownership check would have refused {operation} on session {session_id!r} ({problem}); allowed because session_ownership={mode!r}.`

Log extra: `{"session_id","ownership_problem"}`.

`describe` texts (exact; `{!r}` is the Python repr, implemented as `pyRepr`):
- MISMATCH: `session_id='X' belongs to a different principal. A session id names storage; it is not authorization on its own.`
- NO_PRINCIPAL: `session_id='X' is owned, but no principal was bound for this call. Bind the caller's verified identity with continuum.session.bind_principal() at your auth boundary.` Keep the Python name in the text for cross-language log parity; the TS README notes that it means `bindPrincipal()`.
- UNVERIFIABLE: `ownership of session_id='X' could not be verified because session persistence is degraded. Refusing rather than assuming the session is unowned.`
- Any other problem: `session_id='X' failed the ownership check ({problem}).`

The message must never contain the stored owner.

Ownership-gated operations: `add_message`, `get_conversation_history`, `get_relevant_memories`, `clear_session`, `delete_session`, `get_session_metadata`, `update_session_metadata`. **Not** gated: `get_or_create_session`.

`pyRepr(str)` rules:
- Use single quotes, unless the string contains `'` and no `"`, in which case use double quotes.
- Escape `\\`, the chosen quote, and `\n`, `\r`, `\t`.
- Write other non-printable characters as `\xNN`, `\uNNNN` or `\UNNNNNNNN`.
- Leave printable non-ASCII characters as they are.

### 3.6 SessionClient behaviour

- **Constructor:** `session_config ?? new SessionConfig()`. It never connects. `initialize()` only sets `_initialized`. An explicit provider is trusted: it is never probed or swapped and is never degraded in `_call`. An explicit memory client is kept. Without one, the memory client is resolved **live** from the container on every call (never cached). `background_tasks` is resolved from the container once and cached; if the container raises, it is None.
- **`provider` getter (sync):** calls `_initialize_provider()`, a legacy synchronous path that uses `list_providers()[0]` as the fallback when the configured name is missing. If the result is still null it throws `SessionNotEnabledError("Session provider is not available. Check SESSION_ENABLED=true and provider configuration (SESSION_REDIS_HOST, SESSION_REDIS_PORT).")`.
- **`_resolve_provider`:**
  1. `provider=="memory"` → `MemorySessionProvider`; this does not set degraded.
  2. `!is_configured()` → fallback with reason `"Redis is not configured"`.
  3. `create_provider` raises `InsecureConfigurationError` → rethrow. Any other error → fallback with `"Redis provider unavailable ({e})"`.
  4. `aping` → if it succeeds, emit the metric (0.0) and return Redis. If it fails, fall back with `"Redis probe failed: {last_probe_error}"`, or `"Redis is unreachable"` when there is no reason.
- **`_fallback_or_fail`:** when `fallback_mode=="fail"` → `SessionConnectionError("Session persistence unavailable and SESSION_FALLBACK_MODE=fail: {reason}")`. Otherwise log the warning (exact text in the source, lines 308–314), set `_degraded=True`, emit the metric (1.0) and return a new `MemorySessionProvider`.
- **`_call`:** on `SessionConnectionError`, rethrow when the provider is explicit, already in-memory, or `fallback_mode=="fail"`. Otherwise call `_degrade_to_memory("Redis became unreachable mid-session ({e})")` (idempotent) and retry the call **once** on the new provider. The new in-memory store is empty, so the retry of `add_message` raises `SessionNotFoundError`. That is the Python behaviour; keep it and let the tests pin it.
- **`_ensure_enabled`** (config.enabled false): `SessionNotEnabledError` with the same text as the provider.
- **Exception wrapping per method.** This asymmetry is intentional and tests depend on it.
  - `get_or_create_session`: logs at ERROR, calls `report_error(context, user_id, metadata={"session_id": the original arg})` and **rethrows the original error**.
  - `add_message`: ownership runs before the try. `SessionNotFoundError` and `SessionMessageLimitError` are rethrown. Anything else → `SessionError("Failed to add message to session: {e}")`.
  - `get_conversation_history`: NotFound and Limit are rethrown. Anything else → `SessionError("Failed to get conversation history: {e}")`.
  - `get_relevant_memories`: if the memory client is missing or disabled → warn `"Memory client not enabled, returning empty list"` and return `[]`. If there is no metadata → warn and return `[]`. Any exception, including NotFound → `SessionError("Failed to get relevant memories: {e}")`. Search args: `user_id`, `agent_id` and `conversation_id` come from the metadata (agent_id from the argument), and `limit`. Returns `search_result.results`.
  - `clear_session`, `delete_session`, `get_session_metadata`, `update_session_metadata`: any exception → `SessionError("Failed to {clear session or delete session or get session metadata or update session metadata}: {e}")`. `update_session_metadata` returning false logs a warning.
- **`add_message` long-term write.** It runs only when `store_in_memory` is true **and** the resolved memory client exists **and** `is_enabled`.
  - effective mode = `"sync"` if inside a Temporal activity, else the configured mode.
  - background mode **and** a registry exists → `spawn(...)`. If `spawn` returns null (no loop; in TS, the registry is closed), run inline.
  - Otherwise run inline. The log reason is `" (forced: Temporal activity)"` when Temporal forced sync over a configured background mode.
- **`_store_in_memory`** never throws.
  1. Calls `_call("get_session_metadata", session_id)`.
  2. If there is no metadata → warning `"⚠️ Cannot store memory: Session metadata not found for session_id=%s"`.
  3. Builds `memory_metadata = copy(metadata) + session_id + _user_id (if metadata.user_id) + _agent_id (if agent_id)`.
  4. Calls `memory_client.add(messages=[message.to_dict()], user_id, agent_id, conversation_id (from the metadata), metadata, custom_prompt=extraction_prompt, pre_store_filter)`.
  5. Excludes the `result.suppressed` set.
  6. Builds `stored_pairs` from `result.results`. A dict uses `memory` or `text` or `str(fact)`, plus `id`. An object uses its attributes.
  7. Runs the fallback filter: call `pre_store_filter(fact_texts)`. If it raises, reject all and log at ERROR. Delete each rejected fact.
     - A fact with no id counts as undeletable (`"<no id>"`).
     - A delete that throws counts as undeletable.
     - A delete that returns **exactly `false`** counts as undeletable. A returned `undefined` counts as success (Python's `is False` check).
     - Log the undeletable facts at ERROR.
     - Keep the facts that are allowed or still stored.
  8. Logs `"✅ Memory: %s fact(s) stored — %s"` (first 3 facts, each truncated to `[:60]`), or a debug line.
  9. Calls `on_stored(final_facts)` only when the list is non-empty. If it throws, log a warning.
  10. Exception classification:
      - `MemoryAccessDeniedError` → info log with `context.policy_name`, no report;
      - `SessionConnectionError` → warning, no report;
      - anything else → error with traceback plus `report_error(context="session_memory_storage")`.
- **Globals:**
  - `initialize_global_session_client(config?, memory?)` is idempotent and returns `client is not None and client.is_enabled`.
  - `get_global_session_client()` auto-initialises.
  - `reset_global_session()` clears it.

### 3.7 Memory errors (codes, categories, severities)

| class | code | category | severity | extra context |
|---|---|---|---|---|
| MemoryError | MEMORY_ERROR | INTERNAL | MEDIUM | — |
| MemoryConfigurationError | MEMORY_CONFIG_ERROR | CONFIGURATION | HIGH | config_key |
| MemoryNotEnabledError | MEMORY_NOT_ENABLED | CONFIGURATION | LOW | — |
| MemoryConnectionError | MEMORY_CONNECTION_ERROR | NETWORK | HIGH | vector_store, host |
| MemorySearchError | MEMORY_SEARCH_ERROR | (inherits INTERNAL) | MEDIUM | query |
| MemoryAddError | MEMORY_ADD_ERROR | (INTERNAL) | MEDIUM | — |
| MemoryDeleteError | MEMORY_DELETE_ERROR | (INTERNAL) | MEDIUM | memory_id |
| MemoryUpdateError | MEMORY_UPDATE_ERROR | (INTERNAL) | MEDIUM | memory_id |
| MemoryIdentifierError | MEMORY_IDENTIFIER_ERROR | VALIDATION | MEDIUM | required_identifier, isolation_level |
| *(new)* MemoryNotFoundError | MEMORY_NOT_FOUND | VALIDATION | MEDIUM | memory_id |

Default messages: "Memory operation failed", "Memory configuration error", "Memory is not enabled", "Failed to connect to vector store", "Memory search failed", "Failed to add memory", "Failed to delete memory", "Failed to update memory", "Invalid or missing memory identifiers". A context key is added only when its value is truthy.

### 3.8 MemoryClient behaviour

- **`is_enabled`:** `config.enabled && _initialized && provider != null`. `_ensure_enabled` raises `MemoryNotEnabledError("Memory operations require memory to be enabled. Set MEMORY_ENABLED=true in your environment.")`.
- **`_initialize_provider`:** if a provider was given, `_initialized = provider.is_initialized`. A missing provider name falls back to `available[0]` with a warning. No providers → error log. Exceptions are logged and **not raised**, so the client stays disabled.
- **Policy gate:**
  1. `resolve_active_policy(store, subject, labels)` returns `(store, subject, labels)`.
  2. If the store or subject is None, return labels without checking.
  3. Otherwise subjects = `[subject, ...sorted(labels)]` if there are labels, else the plain `subject` string. **Not** a 1-element list; keep the union type, because PolicyStore.check accepts either.
  4. Resources, checked in order: `memory:{op}:{scope}`, then `memory:{scope}`. `scope = agent_id or user_id or "unknown"` (truthiness). `op` is `write` (add) or `read` (search).
  5. On deny → `MemoryAccessDeniedError(operation, scope, policy_name)`.
  6. `get`, `get_all`, `delete`, `delete_all`, `update`, `history` and `reset` are **not** gated. Keep that.
- **add order:**
  1. ensure enabled
  2. gate → eff_labels
  3. build the scope (ValueError → `MemoryIdentifierError(str(e), isolation_level=mode, required_identifier=mode if mode!="shared" else None)`)
  4. shared warning (once)
  5. strip hidden characters (copy, never mutate)
  6. convert metadata
  7. provenance stamp, only when there are labels
  8. pre_store_filter capability check (warn once with `"%s does not accept pre_store_filter, …"` using the provider class name)
  9. `provider.add(messages, ...identifiers, metadata, custom_prompt, infer)`
- **search order:**
  1. ensure enabled
  2. truncate to `max_query_chars`, with a warning
  3. gate (read)
  4. scope
  5. limit = `limit || config.search_limit` (0 counts as falsy)
  6. log
  7. `provider.search(query, ...identifiers, limit, filters)`
- **Scope identifiers.** `MemoryScope.to_identifiers()` returns only truthy built-ins plus custom identifiers, so the provider receives `user_id`, `agent_id` or `conversation_id` keys **only when present**. Custom scope identifiers (for example `team_id`) are passed to `provider.add` as extra kwargs, and mem0 would reject them. Python is the same; preserve that and document it.
- **`mark_reviewed`:**
  1. `get`.
  2. If missing → MemoryNotFoundError.
  3. Copy the metadata, or use `{}` if it is not a dict.
  4. Pop `_data_labels`.
  5. Set `_reviewed` to `{by, at: isoformat(now UTC), cleared: sorted(list) if it was a list or tuple, else []}`.
  6. Call `self.update(id, entry.memory, metadata=…)`. The `self.` dispatch matters for subclasses.
- **`close()`:** calls `provider.close()` if there is one and sets `_initialized=False`.
- **`_strip_hidden_from_messages`:**
  - a string is cleaned;
  - a list is copied, with string items cleaned and dict items getting a cleaned copy when `content` is a string;
  - other values are passed through.

### 3.9 Mem0Provider/FilteredMemory semantics

- **`_build_identifiers`:** `conversation_id` maps to `run_id`. Only truthy values are included.
- **`add`:** `metadata` is passed only when it is truthy. `infer=False` is passed only when infer is false. `custom_prompt` is passed as `prompt`. The result's `suppressed` list is set from the gate.
- **`search`:** `filters` is passed only when it is truthy.
- **`get_all`:** `limit` is passed only when it is truthy.
- **`delete_all`:** flushes Milvus first (only when the provider is milvus; errors are swallowed).
- **`update`:** `metadata` is passed when it is not None; `prompt` is passed when `custom_prompt` is set.
- **Init:** `to_mem0_config()`, then a debug log of the **redacted** config (`redact_dict`, or `{"_redacted":"config could not be masked"}` if that fails), then `GatedMemory.from_config`, then the Milvus Strong patch.
- **Not configured:** logs a warning, does not raise, and leaves `_initialized=false`.
- **Gate rules:**
  - The filter receives a **single-element list** `[data]`.
  - The fact is allowed only if some returned item `=== data`.
  - A filter that throws suppresses the fact and logs at ERROR.
  - With no active filter, the gate allows everything and uses no lock.
  - Suppressed texts are collected and returned.
  - `_update_memory` is gated the same way.
- **Seam check:**
  - Missing method → `Mem0SeamError("mem0's {cls}.{name} is missing, so pre_store_filter cannot gate writes before they happen. Pin mem0 to a version that has it, or drop the filter rather than run with one that does nothing.")`.
  - Changed parameters → `"mem0's {cls}.{name} no longer takes {missing} (now: {params}). The pre_store_filter gate reads that argument to decide whether to write; it cannot be trusted as-is."`.

### 3.10 IntelligentMemoryClient semantics

- **`add`:**
  1. Builds `enriched_meta` = base metadata plus `stored_at`.
  2. Scores importance if enabled and an LLM exists. A None score is stored unscored with a warning.
  3. Calls `super.add` with all arguments forwarded.
  4. If entity memory is enabled, there is a `user_id` and an LLM → extract entities, passing `pre_store_filter`.
  5. If profiles are enabled, there is a `user_id` and an LLM → update the profile, passing `pre_store_filter`.

  `_get_llm` returns `container.llm_client`, or null if that throws.
- **`search`:** `super.search`, then `_rerank` if scoring **or** decay is enabled. `_rerank`:
  - `sem` = score, or 0.5 if null;
  - `importance` = `float(metadata.importance ?? 0.5)`;
  - `decay` = `_time_decay` if decay is enabled, else 0;
  - `score = sem*w_s + importance*w_i + decay*w_d`;
  - sort descending by `score || 0` (a stable sort).
- **`_time_decay`:**
  - `raw = metadata.stored_at || created_at`. If it is falsy, return 0. Parse it; any failure returns 0.
  - age in days < 1 → +0.3; < 7 → +0.1; < 90 → 0.0; otherwise −0.2.
- **`search_entities`:** `super.search(query, user_id, limit=limit*4)`, keeps entries with `memory_type == "entity"`, takes the first `limit`. Each record is `{name, type, score, memory}` plus all metadata keys except memory_type, entity_name, entity_type, importance and stored_at.
- **`get_user_profile`:**
  - Calls `super.search("user profile preferences expertise employer", user_id, limit=10)` and keeps entries with `memory_type == "user_profile"`.
  - Takes the max by `stored_at` using **string comparison**. Python `max` returns the first maximal element, so keep first-wins.
  - Parses `profile_json`. Any failure returns None.
- **`prune`:**
  - cutoff = threshold argument ?? config value.
  - Calls `get_all(user_id)` and skips entity and user_profile rows.
  - Deletes a row when `float(importance ?? 0.5) + decay < cutoff`. Delete errors are only logged.
  - Returns the count.
- **`_score_importance`:**
  - The prompt is exact; copy it verbatim.
  - `llm.chat(messages=[{role:"user",content}], config=LLMConfig(model, temperature, max_tokens), auto_session=False)`.
  - The reply is lowercased. Find every label that appears as a whole word. Return a score only when **exactly one** label matches; otherwise None. Exceptions return None.
- **Entities:**
  - The JSON is parsed with `_extract_json`. Any failure aborts quietly.
  - Each entity uses `name.strip()` (skipped if empty), `type` (default `"unknown"`) and `attributes` (default `{}`).
  - Each entity goes through `_passes_filter`, then `super.add(memory_text, user_id, metadata, pre_store_filter)`. Errors are swallowed.
- **Profile update:**
  1. `get_user_profile` → existing.
  2. `sleep(1.5s)`.
  3. LLM call. An empty reply means skip.
  4. Parse with `_extract_json`. Only a dict is accepted; keep only `_PROFILE_KEYS`.
  5. Merge: a list value is unioned with the existing list, in order and deduplicated. Any other value replaces the existing one.
  6. Build `profile_meta` and the summary.
  7. `_passes_filter` → `super.add([{role:"user",content:summary}], user_id, metadata, infer=False, pre_store_filter)`.
- **`_passes_filter`:** `fact in set(filter([fact]))`. If the filter raises → false, with an ERROR log naming the kind (`"entity"` or `"user profile"`).
- **`_to_text`:** a string is returned as is. For a list, take strings as they are and dicts as `content` (default `""`), joined with `"\n"`. Non-string content in a dict is a TypeError in Python (`"\n".join` on a non-str); in TS use `String()` only for strings and skip anything else, and document it.
- **`_extract_json`:** port the five recovery stages in order:
  1. strip the fences and try a direct parse;
  2. first balanced `{…}` (break on the first parse failure);
  3. truncated-array salvage (`{"key": [complete items]}`);
  4. truncated-object repair (cut at the last comma or close an open quote, then close the open brackets, ignoring characters inside strings);
  5. first balanced `[…]`.

  If all fail, raise a JSONDecodeError-equivalent (`SyntaxError` subclass `JsonDecodeError("No valid JSON found")`).

---

## 4. Things that cannot be ported 1:1, and the decided approach

1. **Synchronous memory API (`*_sync` on the base, provider and client; `MemoryClient._run_sync`).** JavaScript cannot block on a promise.
   - **Decision:** drop the 9 `*_sync` methods from `BaseMemoryProvider`, `Mem0Provider` and `MemoryClient` in TS.
   - Ported tests that call `*_sync` become async calls. Tests that only verify `_run_sync` context propagation (security finding F12, `test_memory_sync_policy_context.py`) are replaced by one test: the ambient policy (ALS) is visible inside `MemoryClient.search` when it is called from a synchronous tool wrapper that returns a promise.
   - Document the removal in MIGRATION.md.
2. **ContextVar principal (`set_principal`/`reset_principal` tokens).**
   - **Decision:** use `AsyncLocalStorage`.
     - `bindPrincipal(p, fn)` uses `als.run`.
     - `setPrincipal(p)` uses `als.enterWith({principal:p})` and returns a token `{prev: als.getStore()}`.
     - `resetPrincipal(token)` uses `als.enterWith(token.prev ?? {principal:null})`.
   - Caveat, documented and tested: `enterWith` changes the store for the rest of the current synchronous execution and the async continuations it creates. For framework middleware with separate before and after hooks, recommend `bindPrincipal` around `next()`.
   - Browser builds have no ALS. They use a module-level stack, which is safe only without concurrent requests; the package prints a one-time warning when it is used. The core group's `ContextVar` shim should provide this. If it exists, reuse it.
3. **`asyncio` task spawning and laziness.** Python passes an un-started coroutine to `registry.spawn` and runs it inline if `spawn` returns None.
   - **Decision:** `BackgroundTaskRegistry.spawn(thunk: () => Promise<unknown>, {label}) => Promise or null`. Pass a thunk so that a `null` return lets the caller run it inline without it having started already.
   - `asyncio.Lock` in `_aprovider` becomes a memoised promise.
   - `threading.Lock` (global init, providers, mem0 filter lock) is not needed in single-threaded JS. Every critical section must contain no `await`.
4. **Temporal activity detection.** `temporalio.activity.in_activity()` maps to `@temporalio/activity`'s `Context.current()`, which throws outside an activity.
   - **Decision:** `internals.inTemporalActivity()` does `try { return !!loadOptional("@temporalio/activity")?.Context.current() } catch { return false }`. `loadOptional` uses `createRequire(import.meta.url)` on Node and Bun, and returns null on edge or browser. This keeps the call synchronous.
   - Activities run outside the workflow sandbox, so there is no determinism issue. Session or memory code must never run inside a Temporal **workflow** isolate in TS. The temporal group should assert this.
5. **`asyncio.to_thread` around synchronous mem0.** mem0-TS `Memory` is natively async.
   - **Decision:** call it directly.
   - The thread-pool ContextVar problem that forced instance state and a lock in `filtered_memory.py` does not exist in JS, so the gate uses ALS (§2 row). The fallback is instance state guarded by an async mutex (a promise chain), for the case where mem0-TS turns out to break ALS (for example a worker pool). The WP4 spike decides.
6. **mem0 Python vs mem0ai/oss TS parity.**
   - The config shape differs. Python uses snake_case `{"llm":{"provider","config":{…}},"embedder":…,"vector_store":…,"history_db_path","version":"v1.1"}`. mem0-TS uses camelCase `{llm, embedder, vectorStore, historyDbPath, version}`, with keys like `apiKey`, `model`, `embeddingDims`, `collectionName`, `dimension`, `url`, `host`, `port`, `baseURL`.
     - **Decision:** `MemoryConfig.to_mem0_config()` keeps the Python shape byte for byte, so it can be unit-tested against the Python tests.
     - `@shyftlabs/continuum-memory-mem0` adds `toMem0TsConfig(pyShape)`, a pure, tested translation.
     - Any provider value that mem0-TS does not support (expected candidates: `huggingface`, `cohere`, `vertexai` embedders; `milvus` vector store; the cohere reranker) raises `MemoryConfigurationError("Unsupported … in the TypeScript mem0 provider: X", config_key=…)` at init. Mem0Provider wraps it as `"Failed to initialize mem0: …"`.
   - **Milvus.** mem0-TS may not ship a Milvus store.
     - **Decision:** implement `MilvusVectorStore` against mem0-TS's exported `VectorStore` interface using `@zilliz/milvus2-sdk-node`. `list()` passes `consistency_level: "Strong"` (this replaces `_patch_milvus_strong_consistency`). Add `flush()` for `delete_all`.
     - If the interface is not exported or registerable, Milvus is unsupported in TS v1 and fails with the error above.
   - **Result key casing.** mem0-TS may return `userId`/`runId`/`createdAt`. `MemoryEntry.fromMem0Result` accepts both casings, preferring snake_case.
   - **Shared vector collection between Python and TS:** **unverified**. The stored payload field names may differ (for example `data` vs `memory`, `run_id` vs `runId`). WP8 runs Python mem0 and mem0-TS against one Qdrant collection and records the result. If they differ, ship a payload-normalising vector-store wrapper; if that is not feasible, document that Python and TS must use separate collections. Redis sessions are shared regardless.
   - **History DB.** Python uses SQLite at `history_db_path`; mem0-TS uses `historyDbPath` (better-sqlite3/sqlite3).
     - Keep the path expansion and the `/nonexistent` secure fallback on Node.
     - On edge, set `disableHistory: true`, or use the in-memory history store, and log a warning.
     - Python and TS must **not** share one SQLite file concurrently. Document this.
   - **The private seam** (`_create_memory`, `_update_memory`) exists under unknown TS names. The WP4 spike pins them. `assertMem0SeamIntact()` checks for the presence and arity of the pinned names and throws `Mem0SeamError` with the same message templates.
7. **Redis on edge.** ioredis needs TCP.
   - **Decision:** `@shyftlabs/continuum-session-redis` exports `RedisSessionProvider` (ioredis) and `UpstashRedisSessionProvider` (`@upstash/redis`). They share one implementation through a small `RedisLike` adapter: `get`, `set(k,v,{ex,nx})`, `exists`, `rename`, `llen`, `ltrim`, `lrange`, `del`, `ping`, `multi()` with `set`, `expire`, `rpush` and `del` + `exec()`.
   - Upstash `multi` is atomic. Upstash auto-deserialises JSON by default, so it must be constructed with `automaticDeserialization: false` to keep the stored strings byte-identical.
   - Provider name for the registry: `"upstash"`. `SessionConfig.is_configured` must learn it. This is an approved TS-only extension; Python raises for any provider other than redis.
8. **Signature introspection** (`_provider_supports_gate`, `assert_mem0_seam_intact`). TS has no runtime parameter names.
   - **Decision:** an explicit capability flag `readonly supportsPreStoreFilter?: boolean` on providers, and an arity and presence check for the seam.
   - Behaviour mapping: flag missing or false → warn once and do not pass the filter. That is equivalent to the Python provider whose signature lacks the parameter. A Python provider that only takes `**kwargs` maps to "flag absent".
9. **Latent Python bug: `MemoryNotFoundError` is imported in `mark_reviewed` but not defined in `memory/exceptions.py`.** Python therefore raises `ImportError` when the row is missing. The test `test_missing_row_raises_rather_than_silently_succeeding` uses `pytest.raises(Exception)`, so it passes either way.
   - **Decision:** define `MemoryNotFoundError(MemoryError)` with code `MEMORY_NOT_FOUND` in TS and throw it with the message `No memory with id '{id}' to review` (pyRepr).
   - Flag it upstream as a Python fix. Byte parity does not apply, since Python never produced this error.
10. **Code-point vs UTF-16 slicing and sorting.** Python's `str[:n]`, `len()` and `sorted()` work on code points. This affects:
    - `max_query_chars` (both the length check and the slice);
    - the prompt slices `text[:500]` and `[:800]`;
    - `t[:60]` in logs;
    - `session_id[:8]` (ASCII in practice);
    - `query[:100]`;
    - `sorted(labels)`.

    **Decision:** shared helpers `pyLen`, `pySlice` and `pySortedStrings` (a code-point comparator) from the core py-compat module, used at every one of these call sites.
11. **Python truthiness checks** (`if limit`, `if metadata`, `if not value`, `or` chains). Translate them explicitly:
    - `""`, `0`, `[]`, `{}`, `null` and `undefined` all count as falsy where Python checks truthiness.
    - Empty dict: `if metadata:` in mem0.add must treat `{}` as falsy (use `Object.keys(m).length > 0`).
    - Add a lint note to each WP.
12. **`json.loads` accepting `NaN`/`Infinity`, and float repr on write.** See §3.2. Readers use `JSON.parse`. A Python-written `NaN` in custom metadata would fail to parse in TS: get_messages skips the message, and metadata parsing raises a corrupt-metadata error. Accepted and documented.
13. **Third-party sentinel `SimpleNamespace` results** (tests feed objects instead of dicts to `_store_in_memory`). The TS `_storeInMemory` must accept both plain objects with `memory`/`text`/`id` properties and dicts. They are the same thing in JS.
14. **Logging extras and emoji.** Keep the message templates. `%s` formatting becomes the logging package's printf-style formatter (the logging group decides). Do not translate the emoji.

---

## 5. Tests

Fixture framework mapping used throughout:
- `pytest-asyncio` → native async vitest.
- `AsyncMock` / `MagicMock` → `vi.fn()` / `vi.fn().mockResolvedValue()`.
- `patch("mod.attr")` → `vi.spyOn(internalsObject, "attr")`. Never patch ESM bindings; expose an `internals` object per module for the patched names: `inTemporalActivity`, `sleep`, `getContainer`, `getMetricsCollector`, `reportError`, `createProvider`.
- `monkeypatch.setenv` → `vi.stubEnv` + `resetSettings()`.
- `monkeypatch.setattr(settings, …)` → a settings override helper from the core package.
- `fakeredis.aioredis.FakeRedis` → `ioredis-mock` (supports MULTI, SET EX NX, RENAME, LTRIM, LLEN, RPUSH, LRANGE, EXISTS, EXPIRE, DEL). For semantics ioredis-mock lacks, use `@testcontainers/redis`.
- Live Redis on 6380 (`real_redis`) → `@testcontainers/redis` (`redis:7`), or the env `SESSION_REDIS_HOST/PORT` with `describe.skipIf(!reachable)`.
- Redis TLS (`tests/integration/redis_tls/gen_certs.sh`) → testcontainers with the certificates the same script generates, mounted into the container.
- Live Qdrant / Milvus (`real_qdrant`, `real_milvus`) → `@testcontainers/qdrant`, or a generic container `milvusdb/milvus:v2.4.x` standalone; skip if Docker is absent.
- Live LLM (`real_llm_client`, e2e `skip_if_no_api_key`) → `describe.skipIf(!process.env.OPENAI_API_KEY …)`.
- mem0 Python (`mem0.Memory` stubs) → a fake class injected through `vi.mock("mem0ai/oss", …)`, or constructor injection `new Mem0Provider(config, {memoryClass: Fake})`. Add that DI parameter; it simplifies the tests.
- `freezegun` / datetime manipulation → `vi.useFakeTimers(); vi.setSystemTime(…)`.
- `asyncio.sleep` patch → `vi.spyOn(internals, "sleep").mockResolvedValue()`.

Global fixtures from `tests/conftest.py` to port into `packages/test-utils`:
- `test_id`: `test-` + 12 hex characters
- `session_id`: `sess-{test_id}`
- `user_id`: `user-{test_id}`
- `real_redis`, `real_qdrant`, `real_milvus`, `real_llm_client`
- `container`: `resetContainer()` before and after

### 5.1 Primary test files for this group (port into `packages/{session,session-redis,memory,memory-mem0}/test/`)

| file | lines | tests | covers | fixtures/fakes | vitest equivalent | target package |
|---|---|---|---|---|---|---|
| tests/unit/test_session_identity.py | 425 | 34 | identity hashing, migration (memory + redis), config secret validation | fakeredis (shared FakeRedis across 2 providers), monkeypatch env | ioredis-mock shared instance (`new RedisMock()` + `.duplicate()`), stubEnv | session, session-redis |
| tests/unit/test_session_ownership.py | 596 | 46 | evaluate_ownership truth table, describe, principal binding, client gating, metrics | pytest-asyncio, in-memory provider | vitest; ALS concurrency test with `Promise.all` | session |
| tests/unit/test_session_service_ownership.py | 168 | 11 | agent SessionService ↔ SessionOwnershipError | AsyncMock | vi.fn (run in the agent package; listed here because it depends on the error type) | agent (dep) |
| tests/unit/test_session_lazy_fallback.py | 272 | 11 | lazy resolve, probe once, fallback, explicit provider trust | monkeypatch, AsyncMock, MagicMock | spyOn internals.createProvider | session |
| tests/unit/test_session_midsession_fallback.py | 250 | 5 | `_call` degrade-and-retry | monkeypatch, AsyncMock | vi.fn throwing SessionConnectionError | session |
| tests/unit/test_session_fallback_mode.py | 138 | 9 | degrade vs fail | monkeypatch, AsyncMock | stubEnv | session |
| tests/unit/test_session_health_metric.py | 124 | 7 | `session_persistence_degraded` gauge | monkeypatch metrics collector | spyOn internals.getMetricsCollector | session |
| tests/unit/test_session_probe_reason.py | 103 | 3 | `last_probe_error` reason in fallback message | monkeypatch, AsyncMock | ioredis-mock with `ping` rejecting | session-redis |
| tests/unit/test_session_client_background_memory.py | 482 | 25 | memory_write_mode, Temporal forcing, spawn-None inline, pre_store_filter fallback, on_stored, undeletable handling | AsyncMock, MagicMock, patch `_in_temporal_activity` | spyOn internals.inTemporalActivity; fake BackgroundTaskRegistry | session |
| tests/unit/test_runner_session_preflight.py | 215 | 10 | runner preflight with SessionNotCreatedError | AsyncMock, patch | port with agent group; depends on our errors | agent (dep) |
| tests/unit/test_shared_user_id_collision.py | 369 | 12 | id namespace collisions (`c:`/`u:`) | AsyncMock | vitest | session |
| tests/unit/test_whitespace_user_id_journey.py | 331 | 20 | whitespace user ids normalised across session and memory | mem0 stub | fake Memory class | session + memory |
| tests/unit/test_docs_session_examples.py | 307 | 17 | README/docs examples execute | pytest-asyncio | port docs snippets as TS examples, run them | session |
| tests/unit/test_log_identity.py | 461 | 33 | log_id pseudonyms used in session/memory logs (no raw ids) | monkeypatch, AsyncMock | spy logger; shared with logging group | session/memory + logging |
| tests/unit/test_log_canary.py | 955 | 43 | no secrets or PII in logs across memory/session (incl. mem0 config redaction, temporal) | monkeypatch, mem0, qdrant, temporalio stubs | spy logger; MockActivityEnvironment from `@temporalio/testing` for in-activity | memory-mem0, session (split) |
| tests/unit/test_connector_redis.py | 251 | 23 | RedisConnector built from SessionConfig (TLS options, pool floor) | monkeypatch, AsyncMock | connectors package; asserts SessionConfig fields | connectors (dep) |
| tests/unit/test_connector_vector_store.py | 304 | 29 | VectorStoreConnector.to_mem0_block from MemoryConfig | monkeypatch, Milvus/qdrant stubs | connectors package | connectors (dep) |
| tests/unit/test_embedder_model_normalization.py | 67 | 4 | `_build_embedder_config` openai prefix rules | — | pure unit | memory |
| tests/unit/test_memory_refactored.py | 934 | 52 | config, scopes, types, registry, client delegation, sync wrappers | monkeypatch, qdrant/mem0 stubs | vitest; `*_sync` cases converted to async (§4.1) | memory |
| tests/unit/test_memory_adversarial.py | 1643 | 102 | adversarial memory client: scopes, identifiers, provenance, mark_reviewed, hidden chars, truncation, errors | AsyncMock, MagicMock, patch, mem0/qdrant stubs | vitest; `_mock_provider()` → factory of vi.fn methods + `supportsPreStoreFilter` | memory |
| tests/unit/test_data_label_provenance.py | 953 | 49 | `_data_labels` stamping, sorting, copy-not-mutate, read re-taint | monkeypatch, AsyncMock | vitest (read side lives in agent group; split) | memory + agent |
| tests/unit/memory/test_filtered_memory.py | 292 | 18 | gate allow/deny/raise, seam tripwire, lock isolation, `test_the_provider_uses_the_synchronous_memory` | stub Memory base, Milvus/qdrant | stub base class; replace the "synchronous memory" guard with "provider constructs GatedMemory" | memory-mem0 |
| tests/unit/memory/test_history_fallback.py | 63 | 5 | `/nonexistent` history path → secure per-uid dir, refusal cases | monkeypatch (tempdir, getuid) | `vi.spyOn(os, "tmpdir")`, real fs in `mkdtemp`; skip on win32 | memory |
| tests/unit/memory/test_intelligence_contract.py | 126 | 6 | IntelligentMemoryClient forwards every base kwarg | monkeypatch, mem0 | vitest | memory |
| tests/unit/memory/test_intelligence_importance_parsing.py | 118 | 5 | single-label whole-word parsing | AsyncMock, patch | vitest | memory |
| tests/unit/memory/test_intelligence_importance_tokens.py | 100 | 9 | max_tokens defaults/overrides for the 3 LLM calls | AsyncMock, patch asyncio.sleep | spyOn internals.sleep | memory |
| tests/unit/memory/test_intelligence_pre_store_filter.py | 175 | 8 | entity/profile writes honour filter; profile keys restricted | monkeypatch asyncio.sleep, mem0 | spyOn internals.sleep | memory |
| tests/unit/memory/test_memory_policy_gate.py | 281 | 13 | read/write gate resources, legacy resource, ambient policy | monkeypatch, AsyncMock | ALS policy context from security package | memory |
| tests/unit/memory/test_memory_sync_policy_context.py | 186 | 8 | `_run_sync` copies context (F12) | AsyncMock | **replaced** by the async-ambient-policy test (§4.1); keep the intent assertions | memory |
| tests/unit/memory/test_memory_write_policy.py | 157 | 8 | write gate deny raises MemoryAccessDeniedError | AsyncMock | vitest | memory |
| tests/unit/memory/test_pre_store_filter_plumbing.py | 339 | 13 | filter passed client→provider→gate; old-provider warn-once path | AsyncMock, mem0 | capability flag instead of signature | memory + memory-mem0 |
| tests/unit/test_memory_service_scoping.py | 183 | 10 | agent MemoryService scoping (dep) | AsyncMock | agent group | agent (dep) |
| tests/integration/test_redis_session.py | 113 | 5 | live Redis CRUD | real_redis (6380) | testcontainers redis | session-redis |
| tests/integration/test_redis_session_tls.py | 80 | 2 | rediss:// with CA, cert_reqs | gen_certs.sh, live TLS Redis | testcontainers + certs | session-redis |
| tests/integration/test_session_adversarial.py | 1444 | 43 (3 strict xfail: SESS-101 newline in user_id reaches logs, SESS-104 conversation_id-only → random id, SESS-105 no user_id length cap) | live Redis adversarial: races (SET NX), TTL sync, sliding window, corrupt JSON, key injection | real Redis, patch | testcontainers; strict xfail → `it.fails(...)` (they must keep failing until fixed in both languages) | session-redis |
| tests/integration/test_session_memory.py | 326 | 14 | SessionClient + live Redis + memory | real Redis (+ mem0) | testcontainers | session |
| tests/integration/test_session_preflight_redis.py | 197 | 6 | preflight against live Redis | AsyncMock, MagicMock, mem0 | testcontainers | session (+agent) |
| tests/integration/test_memory_system.py | 415 | 17 | live mem0 + vector store end-to-end | live Qdrant/Milvus + LLM key | testcontainers + skipIf no key | memory-mem0 |
| tests/integration/test_memory_scenarios.py | 543 | 14 | scenario flows (preferences, scoping) | live mem0 | same | memory-mem0 |
| tests/integration/test_memory_stress.py | 254 | 8 | concurrent adds/searches | live mem0 | same, with `p-limit` concurrency | memory-mem0 |
| tests/integration/test_memory_leak.py | 279 | 8 | cross-scope leakage | live mem0 | same | memory-mem0 |
| tests/integration/test_memory_background_write.py | 447 | 13 | background write completes, Temporal sync | AsyncMock, MagicMock, mem0 | fake registry + `@temporalio/testing` | session |
| tests/integration/test_memory_adversarial_integration.py | 608 | 18 | live adversarial memory (Milvus/Qdrant, gate vs delete race) | live Milvus/Qdrant, mem0 | testcontainers milvus/qdrant | memory-mem0 |
| tests/integration/test_qdrant_memory.py | 70 | 3 | Qdrant smoke via memory | real_qdrant | testcontainers qdrant | memory-mem0 |
| tests/integration/test_milvus_memory.py | 69 | 3 | Milvus smoke via memory | real_milvus | testcontainers milvus | memory-mem0 |
| tests/e2e/test_memory_modes.py | 803 | 10 | isolation modes end to end with real LLM + vector store | live services + API key (`skip_if_no_api_key`) | e2e vitest project, skipIf | memory + session |
| tests/e2e/test_agent_edge_cases.py | 732 | 13 | agent runs with sessions (2 direct refs) | live LLM | agent group e2e | agent (dep) |

Primary-file totals: 46 files, about 1,050 test functions. Of these, roughly 790 live in unit files owned by this group and 175 in integration/e2e files owned by this group. The rest are cross-group dependencies listed for coordination.

### 5.2 Indirect consumers (they mock `session_client`/`memory_client` but do not import this group). They are ported by their own groups and must keep passing against the TS SessionClient/MemoryClient interface

- `tests/e2e/`: `test_agent_handoffs.py` (3), `test_agent_run.py` (6), `test_agent_tools.py` (8), `test_decision_trace*.py` (6 files, 11)
- `tests/unit/agent/`:
  - `test_approval_system_one.py` (32), `test_dag_agent.py` (18), `test_handoff_content_trust.py` (29), `test_loop_system_one.py` (14)
  - `test_runner_workflow_dispatch.py` (8), `test_scanner_fail_closed.py` (14)
  - `test_workflow_check_failures.py` (11), `test_workflow_error_propagation.py` (4), `test_workflow_judge_calls.py` (33), `test_workflow_memory_agent.py` (24), `test_workflow_system_one_gate.py` (30), `test_workflow_trace_grouping.py` (10), `test_workflow_verdict_parsing.py` (6)
  - `trace/test_fork_memory_guard.py` (1), `trace/test_trace_executor_capture.py` (9), `trace/test_trace_streaming_model_tier.py` (1)
- `tests/unit/`:
  - `test_agent_runner_save_turn.py` (9), `test_handoff_context.py` (11), `test_handoff_lifecycle_integration.py` (1), `test_local_shop_resources.py` (26)
  - `test_max_turns_partial_response.py` (10), `test_message_builder_refactor.py` (45), `test_output_scanner_streaming.py` (13), `test_run_finalizer_refactor.py` (5)
  - `test_session_service_refactor.py` (16), `test_streaming_handoffs.py` (8), `test_streaming_pretaint_data_label.py` (1), `test_workflow_transparency.py` (12)

Contract they rely on:
- `get_or_create_session`, `add_message(session_id, message, {agent_id, metadata, store_in_memory, extraction_prompt, pre_store_filter, on_stored})`
- `get_conversation_history(session_id, limit)`, `get_relevant_memories`, `get_session_metadata`, `update_session_metadata`
- `is_enabled`, `persistence_degraded`
- `MemoryClient.search/add/is_enabled`

Freeze this interface in WP7 as `SessionClientLike` / `MemoryClientLike` types that the other groups' fakes implement.

### 5.3 New TS-only tests (required)

- `identity-vectors.test.ts`: golden HMAC vectors generated by Python.
- `wire-compat.test.ts`:
  - reads Redis fixtures written by Python (metadata + messages with tool_calls, unicode, a microsecond timestamp, a naive timestamp, a `Z` timestamp);
  - TS-written values are byte-equal to the Python output for the same inputs (ASCII and non-ASCII through `ensure_ascii`).

  Fixtures are produced by a committed Python script `tools/gen_session_fixtures.py` that is run once.
- `cross-runtime.test.ts`: in CI with live Redis, the Python writer feeds the TS reader and the reverse (WP8).
- `principal-als.test.ts`: concurrent `bindPrincipal` calls are isolated, and `setPrincipal`/`resetPrincipal` restore the previous value.
- `extract-json.test.ts`: every Python `_extract_json` case plus fuzzed truncations of known JSON give the same output as Python (generated corpus).

---

## 6. Work packages

Effort is in agent-hours for one coding agent, including the test port.

| id | files (python lines) | depends-on | acceptance criteria | effort |
|---|---|---|---|---|
| **05-session-memory-WP1**: session foundations | session/types.py (128), session/exceptions.py (101), session/identity.py (130), session/ownership.py (161), session/principal.py (81), session/base.py (189), session/config.py (332). **1,122 lines** | Core py-compat helpers (`pyIsoformat`, `pyFromIsoformat`, `pyJsonDumps`, `pyRepr`, `pySlice`, `pySortedStrings`), core `settings`, `continuum.exceptions` (`InsecureConfigurationError`), `utils.sanitization`, `security.secrets_guard`, `llm.types.ChatMessage` | Ported `test_session_ownership.py` (pure and principal parts), `test_session_identity.py` (identity and config parts, memory-provider parts deferred to WP6), `test_shared_user_id_collision.py` (id derivation cases). New `identity-vectors.test.ts`, `principal-als.test.ts`, and the types round-trip part of `wire-compat.test.ts` all green. `SessionConfig` throws `SessionConfigurationError` with the exact message when hashing is on and the secret is missing. | 6–8 h |
| **05-session-memory-WP2**: memory foundations | memory/types.py (245), memory/exceptions.py (206), memory/scopes.py (586), memory/base.py (344), memory/providers/\_\_init\_\_.py (111). **1,492 lines** | `continuum.exceptions` (OrchestratorError, ErrorCategory, ErrorSeverity) | Ported scope, type, registry and exception sections of `test_memory_refactored.py`, plus the scope and type sections of `test_memory_adversarial.py`. `MemoryNotFoundError` added. `MemoryEntry.fromMem0Result` accepts snake and camel keys. | 5–7 h |
| **05-session-memory-WP3**: memory config + client + barrel | memory/config.py (524), memory/client.py (946), memory/\_\_init\_\_.py (175). **1,645 lines** | WP2. `security.policy_context` (`resolveActivePolicy`, ALS-based), `security.policy.PolicyStore`, `llm.untrusted_content.stripHiddenChars`, `connectors/vector_store.VectorStoreConnector.toMem0Block` (via a structural interface), `agent.exceptions.MemoryAccessDeniedError` (or a name-based check), logging | Ported `test_memory_refactored.py` (config and client; `*_sync` converted to async), `test_memory_adversarial.py` (client: provenance, mark_reviewed, hidden chars, truncation, shared warning), `test_memory_policy_gate.py`, `test_memory_write_policy.py`, the replacement for `test_memory_sync_policy_context.py`, `test_embedder_model_normalization.py`, `test_history_fallback.py`, and the client half of `test_pre_store_filter_plumbing.py`. `to_mem0_config()` output deep-equals the Python output for 8 representative configs (fixtures generated by Python). | 9–12 h |
| **05-session-memory-WP4**: mem0 provider + pre-write gate (`@shyftlabs/continuum-memory-mem0`) | memory/providers/mem0.py (816), memory/providers/filtered_memory.py (235). **1,051 lines** | WP3. External: `mem0ai` (pin an exact version ≥ 2 weeks old), `@zilliz/milvus2-sdk-node`, `@qdrant/js-client-rest`. **Spike first (≤2 h):** (a) the mem0-TS write funnel method names and arity; (b) whether ALS survives mem0-TS internals; (c) vector store and embedder support matrix; (d) whether the `VectorStore` interface can be registered for Milvus; (e) result key casing. Record the findings in `packages/memory-mem0/SPIKE.md` | Ported `test_filtered_memory.py` (with the sync-memory guard reinterpreted), the provider half of `test_pre_store_filter_plumbing.py`, the mem0 cases of `test_log_canary.py` (redacted config), `test_qdrant_memory.py`, and `test_milvus_memory.py` (or a documented skip if Milvus is unsupported). `toMem0TsConfig` unit tests. Every swallow-and-neutral-return behaviour in §3.9 has a test. | 12–16 h (XL, external uncertainty) |
| **05-session-memory-WP5**: IntelligentMemoryClient | memory/intelligence.py (938). **938 lines** | WP3. `llm.config.LLMConfig`, the container `llmClient.chat(...)` with `auto_session:false`, core settings (`default_llm_model`, `default_llm_max_tokens`) | Ported `test_intelligence_contract.py`, `test_intelligence_importance_parsing.py`, `test_intelligence_importance_tokens.py`, `test_intelligence_pre_store_filter.py`. New `extract-json.test.ts` equals the Python corpus. Prompts are byte-equal to Python (snapshot generated from Python). | 6–8 h |
| **05-session-memory-WP6**: session providers (`memory` in core pkg, `redis` + `upstash` in `@shyftlabs/continuum-session-redis`) | session/providers/\_\_init\_\_.py (118), session/providers/memory.py (252), session/providers/redis.py (852). **1,222 lines** | WP1. `connectors/redis.RedisConnector` (ioredis client builder honouring the TLS fields), observability `observe`, core settings (`shared_services_enabled`). External: `ioredis`, `ioredis-mock`, `@upstash/redis`, `@testcontainers/redis` | Ported `test_session_identity.py` (migration on both providers with shared ioredis-mock), `test_session_probe_reason.py`, `test_redis_session.py`, `test_redis_session_tls.py`, `test_session_adversarial.py` (40 pass + 3 `it.fails`). Command-sequence tests that assert the exact Redis command order and MULTI grouping of §3.3 with a recording RedisLike fake. Upstash variant passes the same provider contract suite (shared `describe.each`). | 10–13 h |
| **05-session-memory-WP7**: SessionClient + barrel | session/client.py (1,326), session/\_\_init\_\_.py (96). **1,422 lines** | WP1, WP6, WP3 (`MemoryClient` type + `isEnabled/add/delete/search`). `core.background_tasks` (thunk-based `spawn`), `core.container`, observability (`observe`, `reportError`, `getMetricsCollector`), `agent.exceptions.MemoryAccessDeniedError`, optional `@temporalio/activity` | Ported `test_session_lazy_fallback.py`, `test_session_midsession_fallback.py`, `test_session_fallback_mode.py`, `test_session_health_metric.py`, `test_session_client_background_memory.py`, `test_session_ownership.py` (client gating part), `test_docs_session_examples.py`, `test_whitespace_user_id_journey.py`, `test_log_identity.py` (session parts), `test_session_memory.py`, `test_session_preflight_redis.py`, `test_memory_background_write.py`. `SessionClientLike` and `MemoryClientLike` interfaces exported and frozen for other groups. | 12–15 h |
| **05-session-memory-WP8**: cross-language compatibility and live integration (no new Python source; test and fixture tooling only) | 0 Python lines. `tools/gen_session_fixtures.py`, `tools/gen_memory_config_fixtures.py`, the CI job | WP4, WP5, WP7 | `wire-compat.test.ts` and `cross-runtime.test.ts` green against a live Redis shared by a Python 3.13 + continuum 2.1.0 process and the TS process (both directions, including hashed-id migration done by the other runtime). Shared-Qdrant mem0 payload experiment executed and the decision recorded (§4.6). Ported live suites green or skip-documented: `test_memory_system.py`, `test_memory_scenarios.py`, `test_memory_stress.py`, `test_memory_leak.py`, `test_memory_adversarial_integration.py`, `tests/e2e/test_memory_modes.py`. | 8–10 h |

Ordering: WP1 ∥ WP2, then WP3 and WP6 in parallel, then WP4 ∥ WP5 ∥ WP7, then WP8. Critical path: WP2 → WP3 → WP7 → WP8, about 35–45 agent-hours. Total effort is about 68–89 agent-hours.

Checklist that applies to every WP:
- Translate truthiness explicitly (§4.11).
- Slice and sort by code points (§4.10).
- No `await` inside critical sections (§4.3).
- Exception class names and messages verbatim (§3).
- Public snake_case → camelCase mapping table updated in the package README.
- No URLs or credentials hard-coded beyond the documented defaults.
