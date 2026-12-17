# @shyftlabs/continuum-session

Short-term session memory for Continuum agents: session data models and their Redis wire format,
session-id derivation (plaintext or HMAC), the ownership decision, the context-bound principal, the
provider contract, the provider registry, the in-memory provider, `SessionConfig` and
`SessionClient`. The Redis and Upstash providers ship in `@shyftlabs/continuum-session-redis`.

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

Session keys, stored JSON and timestamps follow a fixed wire format, so every process that shares
the Redis store reads the same data.

## API

- Principal: `bindPrincipal(p, fn)` (returns `fn()`'s result), `getPrincipal`, `setPrincipal`,
  `resetPrincipal`.
- Ownership: `evaluateOwnership({ storedUserId, principal, mode, requirePrincipal, unverifiable })`,
  `describe`.
- Session ids: `computeSessionId(sid, user, conv, { secret })`, `legacySessionId`,
  `derivePlaintextKey`, `hashKey`, `generateSessionId`.
- Models: `SessionMetadata` has camelCase fields; `toDict()` / `SessionMetadata.fromDict()` use
  snake_case keys.
- Errors: `new SessionError(msg, { sessionId, originalError })`; `SessionMessageLimitError` takes
  `{ currentCount, maxMessages }`.
- Providers: `getOrCreateSession` and the other provider methods take positional arguments;
  `await using provider = ...` closes the provider. `sessionMetadataKey(prefix, id)` and
  `sessionMessagesKey(prefix, id)` build the Redis keys.
- `SessionConfig` uses snake_case fields (they are wire keys), with `active_session_id_secret`,
  `is_configured()` and `get_redis_url()`.
- `new SessionClient({ sessionConfig, memoryClient, provider, autoInitialize, backgroundTasks })`:
  `getOrCreateSession(sessionId?, userId?, conversationId?)`,
  `addMessage(sid, msg, { agentId, metadata, storeInMemory, extractionPrompt, preStoreFilter, onStored })`,
  `getConversationHistory(sid, limit?)`, `getRelevantMemories(sid, query, { agentId, limit })`,
  `clearSession`, `deleteSession`, `getSessionMetadata`, `updateSessionMetadata`, `isEnabled`,
  `persistenceDegraded`, `setProvider`.
- Global client: `initializeGlobalSessionClient`, `getGlobalSessionClient`, `resetGlobalSession`.
- Tests: `vi.spyOn(sessionClientInternals, "inTemporalActivity" | "reportError" | "getMetricsCollector")`.

Notes:

- The `NO_PRINCIPAL` refusal has fixed message text; wrap the call in `bindPrincipal()` to supply a
  principal.
- `setPrincipal` changes the principal for the rest of the current synchronous execution and the
  async work it starts. For middleware with separate before and after hooks, wrap `next()` with
  `bindPrincipal` instead.
- Invalid `SessionConfig` field types throw a `ZodError`.
- `preStoreFilter` and `onStored` may return a promise, which is awaited.
- `SessionClient` writes to the memory client through the structural `MemoryClientLike` interface
  (`MemoryClient` satisfies it); `SessionClientLike` is the surface other packages' fakes implement.
- Inside a Temporal activity (`@temporalio/activity`, an optional peer) memory writes are always
  synchronous. Without a registered runtime container there is no implicit memory client.

Docs: [session.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/session.md) · [GUIDE.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/GUIDE.md). Licensed under the Apache License, Version 2.0.
