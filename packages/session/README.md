# @shyftlabs/continuum-session

Short-term session memory for Continuum agents (port of `continuum.session`): session data models and
their Redis wire format, session-id derivation (plaintext or HMAC), the ownership decision, the
context-bound principal, the provider contract, the provider registry, the in-memory provider,
`SessionConfig` and `SessionClient`. The Redis and Upstash providers ship in `@shyftlabs/continuum-session-redis`.

```bash
npm install @shyftlabs/continuum-session @shyftlabs/continuum-session-redis ioredis
```

```ts
import "@shyftlabs/continuum-session-redis"; // registers "redis"; without it the in-memory provider is used
import { bindPrincipal, SessionClient } from "@shyftlabs/continuum-session";

const sessions = new SessionClient();
await bindPrincipal("user-123", async () => {
  const sid = await sessions.getOrCreateSession(null, "user-123", "conv-1"); // "c:conv-1:u:user-123"
  await sessions.addMessage(sid, { role: "user", content: "Hello" });
  console.log(await sessions.getConversationHistory(sid));
});
```


Sessions are shared with Python processes: keys, JSON (written with `pyJsonDumps`) and timestamps
(`PyDateTime`, byte-exact `isoformat`) match `continuum` 2.1.0.

## Python to TypeScript names

| Python | TypeScript |
|---|---|
| `bind_principal(p)` (context manager) | `bindPrincipal(p, fn)` (returns `fn()`'s result) |
| `get_principal` / `set_principal` / `reset_principal` | `getPrincipal` / `setPrincipal` / `resetPrincipal` |
| `evaluate_ownership(*, stored_user_id, principal, mode, require_principal, unverifiable)` | `evaluateOwnership({storedUserId, principal, mode, requirePrincipal, unverifiable})` |
| `ownership.describe` | `describe` |
| `compute_session_id(sid, user, conv, *, secret)` | `computeSessionId(sid, user, conv, {secret})` |
| `legacy_session_id` / `derive_plaintext_key` / `hash_key` | `legacySessionId` / `derivePlaintextKey` / `hashKey` |
| `generate_session_id` | `generateSessionId` |
| `SessionMetadata.to_dict` / `from_dict` | `toDict()` / `SessionMetadata.fromDict()` (fields camelCase, dict keys snake_case) |
| `SessionError(msg, session_id, original_error)` | `new SessionError(msg, {sessionId, originalError})` |
| `SessionMessageLimitError(..., current_count, max_messages)` | `{currentCount, maxMessages}` options |
| `BaseSessionProvider.get_or_create_session` etc. | `getOrCreateSession` etc. (same positional order) |
| `async with provider:` | `await using provider = ...` |
| `RedisSessionProvider._get_metadata_key` / `_get_session_key` | `sessionMetadataKey(prefix, id)` / `sessionMessagesKey(prefix, id)` |
| `SessionConfig` fields, `active_session_id_secret`, `is_configured()`, `get_redis_url()` | unchanged (snake_case) |
| `SessionClient(session_config=, memory_client=, provider=, auto_initialize=, background_tasks=)` | `new SessionClient({sessionConfig, memoryClient, provider, autoInitialize, backgroundTasks})` |
| `client.get_or_create_session(session_id=, user_id=, conversation_id=)` | `getOrCreateSession(sessionId?, userId?, conversationId?)` (positional) |
| `client.add_message(sid, msg, *, agent_id, metadata, store_in_memory, extraction_prompt, pre_store_filter, on_stored)` | `addMessage(sid, msg, {agentId, metadata, storeInMemory, extractionPrompt, preStoreFilter, onStored})` |
| `get_conversation_history(sid, limit)` / `get_relevant_memories(sid, query, *, agent_id, limit)` | `getConversationHistory(sid, limit?)` / `getRelevantMemories(sid, query, {agentId, limit})` |
| `clear_session` / `delete_session` / `get_session_metadata` / `update_session_metadata` | `clearSession` / `deleteSession` / `getSessionMetadata` / `updateSessionMetadata` |
| `is_enabled` / `persistence_degraded` / `set_provider` | `isEnabled` / `persistenceDegraded` / `setProvider` |
| `initialize_global_session_client` / `get_global_session_client` / `reset_global_session` | `initializeGlobalSessionClient` / `getGlobalSessionClient` / `resetGlobalSession` |
| patching `continuum.session.client._in_temporal_activity`, `report_error`, `get_metrics_collector` | `vi.spyOn(sessionClientInternals, "inTemporalActivity" / "reportError" / "getMetricsCollector")` |

Notes:

- The `NO_PRINCIPAL` refusal text names `continuum.session.bind_principal()` for cross-language log
  parity; in TypeScript that is `bindPrincipal()`.
- `setPrincipal` changes the principal for the rest of the current synchronous execution and the
  async work it starts. For middleware with separate before and after hooks, wrap `next()` with
  `bindPrincipal` instead.
- Invalid `SessionConfig` field types throw a `ZodError` (pydantic raises `ValidationError`).
- `pre_store_filter` and `on_stored` are synchronous in Python; `preStoreFilter` and `onStored` may
  also return a promise, which is awaited.
- `SessionClient` writes to the memory client through the structural `MemoryClientLike` interface
  (`MemoryClient` satisfies it); `SessionClientLike` is the surface other packages' fakes implement.
- Inside a Temporal activity (`@temporalio/activity`, an optional peer) memory writes are always
  synchronous. Without a registered runtime container there is no implicit memory client.


Docs: [session.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/session.md) · [GUIDE.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/GUIDE.md). Licensed under the Apache License, Version 2.0.
