# Session Module

Short-term, Redis-backed conversation history with TTL, message limits,
and multi-tenant key-prefix isolation. `AgentRunner` uses sessions
automatically when you pass a `sessionId`: most app code never calls
`SessionClient` directly.

Persistence is initialized **lazily** (no connection until the first session
op) and degrades cleanly to a non-durable in-memory store if Redis is
unreachable: see [§10](#10--lazy-initialization--in-memory-fallback).

Install:

```bash
pnpm add shyftlabs-continuum-ts
```

> **TS difference:** the Redis provider is its own package,
> `shyftlabs-continuum-ts/session-redis` (`ioredis` is its optional peer). Importing it
> registers the `"redis"` provider; without it a session client falls back to
> the in-memory store (§10). For edge runtimes, `shyftlabs-continuum-ts/session-redis/upstash`
> registers an `"upstash"` provider over Upstash's REST API.

> **Interop with Python.** The TS and Python SDKs share sessions. Redis keys
> (`<key_prefix>:<session_id>:messages`, `<key_prefix>:<session_id>:metadata`)
> and the JSON stored under them are byte-compatible, and the session-id
> derivation is the same, so the same identifiers resolve to the same session in
> both languages. With `SESSION_HASH_IDS=true`, give both the **same**
> `SESSION_ID_SECRET`: the same secret makes the same ids. A conversation
> started by a Python worker continues in a TS worker, and the reverse.

---

## 1 · Quick start

```ts
import "shyftlabs-continuum-ts/session-redis";
import { bindPrincipal, type ChatMessage, SessionClient } from "shyftlabs-continuum-ts/session";

const client = new SessionClient(); // uses env defaults

// Bind the caller's identity once, where your app has just authenticated the
// request. Everything inside the callback inherits it; see §11.
await bindPrincipal("user-123", async () => {
  const sid = await client.getOrCreateSession(null, "user-123", "conv-456");

  await client.addMessage(sid, { role: "user", content: "Hello" });
  await client.addMessage(sid, { role: "assistant", content: "Hi!" });

  const history: ChatMessage[] = await client.getConversationHistory(sid);
});
```

> ⚠️ `addMessage()` takes a `ChatMessage` object as its second argument, and
> options (metadata, memory cascade) as a third. There are no `role` / `content`
> arguments.

> ⚠️ Without `bindPrincipal`, every call above that touches the session raises
> `SessionOwnershipError` when the session records an owner and the caller
> must say who it is. Sessions created with no `userId` have no owner and need no
> principal. See §11.

> **TS difference:** Python's `with bind_principal("user-123"):` block becomes
> `bindPrincipal("user-123", fn)`, which runs `fn` (sync or async) with the
> principal bound in AsyncLocalStorage and returns what `fn` returns.

---

## 2 · `SessionClient`

`import { SessionClient } from "shyftlabs-continuum-ts/session"`

```ts
import { SessionClient } from "shyftlabs-continuum-ts/session";

new SessionClient({
  sessionConfig: null,   // SessionConfig; default new SessionConfig()
  memoryClient: null,    // MemoryClient; default: the container's
  provider: null,        // BaseSessionProvider; default: resolved lazily
  autoInitialize: true,
});
```

The optional `memoryClient` lets the session client double-write
messages to long-term memory: see Section 5.

### Properties

- `provider: BaseSessionProvider`: concrete provider (Redis by default)
- `config: SessionConfig`
- `memoryClient`: pulled from the global container
- `isEnabled: boolean`
- `persistenceDegraded: boolean`: `true` once the client has fallen back from
  Redis to the in-memory store at runtime (see §10). Stays `false` when
  `"memory"` was chosen on purpose: it flags an *unplanned* loss of durability,
  not in-memory use itself.

### Methods

All session methods are async and traced (`observe`).

| Method | Returns | Notes |
|---|---|---|
| `initialize()` | `boolean` | Runs once. Most callers don't need this: `autoInitialize: true` covers it |
| `setProvider(provider)` | `void` | Swap providers at runtime |
| `getOrCreateSession(sessionId, userId, conversationId)` | `string` | Returns the session id (creates if missing); all three default to `null`; maps to mem0's `run_id` |
| `addMessage(sessionId, message, { agentId, metadata, storeInMemory, extractionPrompt, preStoreFilter, onStored })` | `void` | 🔒 Append message; optionally cascade to mem0 with custom extraction prompt and PII filter |
| `getConversationHistory(sessionId, limit)` | `ChatMessage[]` | 🔒 `limit` (default `null`) counts turns |
| `getRelevantMemories(sessionId, query, { agentId, limit })` | `unknown[]` | 🔒 Semantic search over mem0 long-term memory using this session's scope |
| `clearSession(sessionId)` | `boolean` | 🔒 Drop messages, keep metadata |
| `deleteSession(sessionId)` | `boolean` | 🔒 Drop everything |
| `getSessionMetadata(sessionId)` | `SessionMetadata \| null` | 🔒 |
| `updateSessionMetadata(sessionId, metadata)` | `boolean` | 🔒 Redis-provider-specific |

🔒 = ownership-checked. When the stored session records an owner, the caller
must have bound a matching principal or the call raises
`SessionOwnershipError`. See §11.

### Global helpers

```ts
import {
  getGlobalSessionClient,
  initializeGlobalSessionClient,
  resetGlobalSession,
} from "shyftlabs-continuum-ts/session";

initializeGlobalSessionClient();          // boolean
const client = getGlobalSessionClient();  // singleton, lazy
resetGlobalSession();                     // for tests
```

---

## 3 · `SessionConfig`

`import { SessionConfig } from "shyftlabs-continuum-ts/session"`

Field names are the Python ones (snake_case); unset fields default from
`settings`, read from the same env vars.

| Field | Type | Default | Description |
|---|---|---|---|
| `provider` | `string` | `"redis"` | Built-in: `"redis"` (durable) and `"memory"` (in-process, non-durable); `"upstash"` with `shyftlabs-continuum-ts/session-redis/upstash` |
| `enabled` | `boolean` | `settings.sessionEnabled` | Master switch |
| `redis_host` | `string` | `settings.sessionRedisHost` | |
| `redis_port` | `number` | `settings.sessionRedisPort` | **Default `6380`**, not `6379` |
| `redis_password` | `string \| null` | `settings.sessionRedisPassword` | |
| `redis_db` | `number` | `settings.sessionRedisDb` | |
| `redis_ssl` | `boolean` | `settings.sessionRedisSsl` | |
| `redis_max_connections` | `number` | `10` | Pool size |
| `ttl_seconds` | `number` | `settings.sessionTtlSeconds` | Default 7 days |
| `max_messages` | `number` | `settings.sessionMaxMessages` | Default 1000 |
| `key_prefix` | `string` | `settings.sessionKeyPrefix` | Default `"orchestrator:session"` |
| `message_limit_strategy` | `"error" \| "sliding_window"` | `"sliding_window"` | When `max_messages` is hit |
| `sliding_window_trim_count` | `number` | `100` | How many oldest messages to drop |
| `fallback_mode` | `"degrade" \| "fail"` | `settings.sessionFallbackMode` (`"degrade"`) | What to do when Redis is unreachable: see §10 |
| `session_ownership` | `"open" \| "audit" \| "enforce"` | `settings.sessionOwnership` (`"enforce"`) | How to react when a caller touches a session owned by someone else: see §11 |
| `require_principal` | `boolean` | `settings.sessionRequirePrincipal` (`false`) | Treat "no principal bound" as an ownership problem: see §11 |
| `hash_session_ids` | `boolean` | `settings.sessionHashIds` (`false`) | Derive session ids as an HMAC instead of plaintext: see §11 |
| `session_id_secret` | `string \| null` | `settings.sessionIdSecret` | HMAC key; required when `hash_session_ids` is on |

```ts
import { SessionConfig } from "shyftlabs-continuum-ts/session";

const config = new SessionConfig({ provider: "memory", ttl_seconds: 3600 });
```

Methods:
- `is_configured(): boolean`
- `get_redis_url(): string`: useful for plumbing third-party libs at the same instance

---

## 4 · Types

`import { generateSessionId, Session, SessionMessage, SessionMetadata } from "shyftlabs-continuum-ts/session"`

### `Session`
- `sessionId: string`
- `metadata: SessionMetadata`
- `messages: ChatMessage[]`

### `SessionMetadata`
- `sessionId: string`
- `userId: string | null`
- `agentId: string | null`
- `conversationId: string | null`
- `createdAt`, `lastAccessedAt`: timestamps
- `messageCount: number` (default 0)
- `custom: Record<string, unknown>`

`toDict()` and `SessionMetadata.fromDict(data)` (de)serialise for Redis, with
the Python keys (`session_id`, `last_accessed_at`, …) and Python `isoformat`
timestamps.

### `SessionMessage`
- `message: ChatMessage`
- `timestamp`
- `metadata: Record<string, unknown>`: `trace_id`/`span_id` are managed by tracing, no need to set them by hand

### `generateSessionId(): string`
Returns a UUID-based session id; the framework calls this for you when
you don't provide one.

---

## 5 · Long-term memory cascade

When you call `addMessage(sid, message, { storeInMemory: true })` (the
default), the session client also writes to mem0 with the same scope
(`run_id` = session id, `user_id`, `agent_id`). Three optional hooks let you
customize:

| Option | Purpose |
|---|---|
| `extractionPrompt: string` | Custom prompt for mem0's fact extraction LLM |
| `preStoreFilter: (facts: string[]) => string[] \| Promise<string[]>` | Gate the extracted facts before mem0 stores them (PII redaction, etc.) |
| `onStored: (items) => void` | Callback after mem0 returns extracted memories |

Set `storeInMemory: false` to keep a session purely short-term and skip
the mem0 write: useful for ephemeral flows or when running without
a vector store.

---

## 6 · Provider system

`import { BaseSessionProvider, createProvider, getProviderClass, listProviders, registerProvider } from "shyftlabs-continuum-ts/session"`

`BaseSessionProvider` defines the abstract async API:
`getOrCreateSession`, `addMessage`, `getMessages`,
`getSessionMetadata`, `updateSessionMetadata`, `clearSession`,
`deleteSession`, `close`. The built-in `RedisSessionProvider`
(`shyftlabs-continuum-ts/session-redis`) implements this with:

- Redis Lists for messages (chronological ordering)
- JSON-encoded metadata
- TTL via `EXPIRE`
- Sliding-window trim on overflow
- `(user_id, agent_id) -> session_id` lookup keys for
  `getOrCreateSession`

`isRedisAvailable()` returns `false` until the `"redis"` provider is
registered (import `shyftlabs-continuum-ts/session-redis`, with `ioredis` installed).

The second built-in is `MemorySessionProvider` (`provider: "memory"`): an
in-process store that mirrors the same semantics (deterministic session ids,
sliding-window trim, metadata) but holds everything in a `Map`. It is
**non-durable** (state is lost when the process exits) and it never raises a
connection error. It serves two roles: an explicit zero-dependency provider for
ephemeral or test flows, and the automatic fallback target when Redis is
unreachable (see §10).

To swap in a custom provider, subclass `BaseSessionProvider` (implement the
abstract methods above plus the `providerName` and `isInitialized` getters;
the constructor takes the `SessionConfig`) and register the class:

```ts
import {
  type BaseSessionProvider,
  registerProvider,
  SessionClient,
  SessionConfig,
  type SessionProviderClass,
} from "shyftlabs-continuum-ts/session";

declare const MyProvider: SessionProviderClass; // class MyProvider extends BaseSessionProvider { ... }

registerProvider("my", MyProvider);
const client = new SessionClient({ sessionConfig: new SessionConfig({ provider: "my" }) });
```

---

## 7 · Exceptions

`import { SessionConfigurationError, SessionConnectionError, SessionError, SessionMessageLimitError, SessionNotEnabledError, SessionNotFoundError, SessionOwnershipError } from "shyftlabs-continuum-ts/session"`

`SessionOwnershipError` is raised when the caller does not own the session they
named: see §11. It is the one exception `AgentRunner` does **not** swallow: a
refused read or write reaches your code instead of becoming a log line.

Constructors share a common shape `(message, { sessionId, originalError })`.
`SessionMessageLimitError` adds `currentCount` and `maxMessages`.

```ts
import { SessionClient, SessionOwnershipError } from "shyftlabs-continuum-ts/session";

const client = new SessionClient();
try {
  await client.getConversationHistory("u:someone-else");
} catch (e) {
  if (e instanceof SessionOwnershipError) {
    // 403 for the caller
  } else {
    throw e;
  }
}
```

---

## 8 · Common patterns

### Add a system event without a user message

```ts
import { SessionClient } from "shyftlabs-continuum-ts/session";

const client = new SessionClient();
const sid = await client.getOrCreateSession();

await client.addMessage(
  sid,
  { role: "system", content: "User upgraded to Pro tier." },
  { storeInMemory: false },
);
```

### Resume an existing conversation

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";
import { bindPrincipal, SessionClient } from "shyftlabs-continuum-ts/session";

const client = new SessionClient();
const runner = new AgentRunner();
const agent = new BaseAgent({ name: "assistant", instructions: "Be helpful." });

await bindPrincipal("u1", async () => {
  const sid = await client.getOrCreateSession(null, "u1", "c1");
  const history = await client.getConversationHistory(sid, 20);
  const resp = await runner.run(agent, "Hi again", { sessionId: sid, userId: "u1" });
});
// The runner reloads history from Redis automatically: you don't need
// to inject `history` into the input.
```

### Manual cleanup

```ts
import { bindPrincipal, SessionClient } from "shyftlabs-continuum-ts/session";

const client = new SessionClient();
const sid = "u:u1";

await bindPrincipal("u1", () => client.deleteSession(sid));
```

---

## 9 · Gotchas

- **Pass a `ChatMessage` object** as the second argument of `addMessage`, not
  separate role and content arguments.
- **Redis port is `6380`** in this kit (mapped from container `6379`)
  to avoid clashes with any other Redis on your machine. If you change
  it, update both `docker-compose.yml` *and* `.env`'s
  `SESSION_REDIS_PORT`.
- **`session_id == run_id`** in mem0. The framework standardizes on this:
  don't pass different values to memory and session APIs for the same
  conversation.
- **TTL defaults to 7 days**. After that, sessions vanish. Bump
  `SESSION_TTL_SECONDS` if you need longer retention.
- **Sliding-window trim drops 100 oldest messages by default** when
  `max_messages` is hit. If you'd rather error out, set
  `message_limit_strategy: "error"` and catch `SessionMessageLimitError`.
- **Forgot `import "shyftlabs-continuum-ts/session-redis"`?** Then no `"redis"` provider is
  registered, and with the default `fallback_mode: "degrade"` every session
  silently lives in process memory (one warning is logged,
  `persistenceDegraded` is `true`). Import it once at startup.
- **Bind the principal around the work, not around a call that returns a
  stream** (§11): `bindPrincipal` scopes the callback, and an async iterator
  consumed after the callback returns runs without it.

---

## 10 · Lazy initialization & in-memory fallback

The session client **never connects to Redis at construction time**. The
provider is resolved lazily on the first session operation. Two consequences:

- **Disabled or unconfigured persistence costs nothing.** If sessions are off,
  or no Redis host is set, no connection is attempted and no warnings are
  logged: the feature is silent when it isn't in use.
- **Startup never blocks** on a slow or absent Redis.

### What happens when Redis is unreachable

There are two moments persistence can fail, both governed by `fallback_mode`:

1. **At first use**: the lazy connect/ping fails (Redis down or misconfigured).
2. **Mid-session**: Redis was reachable, then drops out partway through a
   conversation. Any session op that raises `SessionConnectionError` triggers
   the same handling.

| `fallback_mode` | Behavior on failure |
|---|---|
| `"degrade"` *(default)* | Swap to `MemorySessionProvider` and keep serving. Durability is lost, but the request succeeds. The client sets `persistenceDegraded = true` and emits the `session_persistence_degraded` gauge. **One** warning is logged for the transition, not one error per request. |
| `"fail"` | Raise `SessionConnectionError` instead of silently degrading. Use this when a session write *must* be durable and you'd rather surface the outage. |

Set it via the `SESSION_FALLBACK_MODE` environment variable (`degrade` | `fail`)
or per-client with `new SessionConfig({ fallback_mode: ... })`.

### Observing the degraded state

Degradation is intentionally quiet on the request path, so it is surfaced for
operators two ways (see [observability.md](observability.md)):

- **Health check** `session_persistence` flips from `healthy` to `degraded`.
- **Metric** `session_persistence_degraded` is a gauge: `1.0` while degraded,
  `0.0` when healthy.

```ts
import { SessionClient, SessionConfig } from "shyftlabs-continuum-ts/session";

const client = new SessionClient({
  sessionConfig: new SessionConfig({ fallback_mode: "degrade" }),
});
const sid = await client.getOrCreateSession(null, "u1"); // Redis down → in-memory
console.assert(client.persistenceDegraded === true);     // durability lost, still serving
```

> **`persistenceDegraded` vs. `provider: "memory"`**: choosing the in-memory
> provider on purpose is *not* a degradation, so the flag stays `false`. The
> flag means specifically "we wanted Redis and couldn't get it."

---

## 11 · Session ownership

A session id names storage. It is not proof of who is calling.

That distinction used to be theoretical, because ids were built in plaintext
from the identifiers they scope: `u:{user_id}`, or
`c:{conversation_id}:u:{user_id}`. Anyone who knew a user id could *construct*
that user's session id and read their history. No leak required.

Two things changed. Ids can now be derived through an HMAC, so they cannot be
constructed; and a session that records an owner is only reachable by a caller
who has said who they are.

### Binding the caller

The framework never derives an identity for you, and deliberately offers no way
to set one from request data: from inside `run()`, a validated user id and a
string someone typed are both just `string`. Only your application knows which
of its values came out of a credential it checked.

So you bind it, once, at that boundary:

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";
import { bindPrincipal } from "shyftlabs-continuum-ts/session";

declare function verifyJwt(header: string | undefined): { id: string }; // your own auth
declare const request: { headers: Record<string, string | undefined> };
declare const sid: string;
const runner = new AgentRunner();
const agent = new BaseAgent({ name: "assistant" });
const message = "What did I order last week?";

const user = verifyJwt(request.headers.authorization);
await bindPrincipal(user.id, () => runner.run(agent, message, { sessionId: sid, userId: user.id }));
```

Everything inside inherits it (`AgentRunner`, `LLMClient`, and any direct
`SessionClient` call) without an argument being threaded through.

> ⚠️ Bind an id you **verified**, not one the caller supplied. Binding
> `request.body.user_id` compares an attacker-controlled value against itself
> and protects nothing. For the same reason, do not reuse the `userId` of
> `shyftlabs-continuum-ts/core`'s execution context: that one is populated by tracing from
> a caller-supplied argument.

Streaming needs the binding *around the iteration*: `runStream()` returns
before any event is produced, so binding only that call protects nothing.
Consume the stream inside the callback:

```ts
import { AgentRunner, BaseAgent } from "shyftlabs-continuum-ts/agent";
import { bindPrincipal } from "shyftlabs-continuum-ts/session";

declare const user: { id: string };
declare const sid: string;
declare function send(event: unknown): void; // e.g. write an SSE frame
const runner = new AgentRunner();
const agent = new BaseAgent({ name: "assistant" });

await bindPrincipal(user.id, async () => {
  for await (const event of runner.runStream(agent, "Hello", { sessionId: sid })) {
    send(event);
  }
});
```

For middleware with separate before/after hooks, `setPrincipal(id)` returns a
token for `resetPrincipal(token)`; prefer wrapping `next()` in `bindPrincipal`.

### What is checked

| stored owner | principal bound | result |
|---|---|---|
| none | anything | allowed: nothing to protect |
| set | matches | allowed |
| set | differs | `SessionOwnershipError` |
| set | none bound | allowed by default; `SessionOwnershipError` when `require_principal` is true |

### What the defaults do not stop

`require_principal` ships **off**, so a caller who names nobody is let through:
the compatibility choice, since every application written before
`bindPrincipal` existed is in exactly that position.

`session_ownership: "enforce"` does not cover this. It refuses a caller who
gives the *wrong* identity, not one who gives *none*. And with
`hash_session_ids` also off, the id is derived in plaintext from the user id it
scopes, so anyone who knows a user id can construct their session id and
present it while naming nobody.

A multi-tenant deployment needs one of these two, and either is sufficient:

```bash
SESSION_REQUIRE_PRINCIPAL=true   # the caller must say who they are
SESSION_HASH_IDS=true            # the id can no longer be derived
```

Sessions created without a `userId` have no owner, so anonymous and
single-user deployments are unaffected.

### Settings

| Variable | Value | What it does |
|---|---|---|
| `SESSION_OWNERSHIP` | `open` | Log the problem quietly, allow the call |
| | `audit` | Log a warning and emit a metric, allow the call: measure before enforcing |
| | `enforce` *(default)* | Raise `SessionOwnershipError` |
| `SESSION_REQUIRE_PRINCIPAL` | `true` | A caller who names nobody is refused |
| | `false` *(default)* | Holding the session id is enough |
| `SESSION_HASH_IDS` | `true` | Ids are `s_<hex>`: not derivable, and no user ids in Redis keys or logs |
| | `false` *(default)* | Ids are `u:{user_id}`: readable, and constructible by anyone who knows a user id |
| `SESSION_ID_SECRET` | a random string | HMAC key. Required when hashing is on; short, memorable and placeholder values are refused at startup |

The defaults are the compatible ones, so that upgrading an existing application
does not break it. For a multi-tenant deployment, set all three:

```bash
SESSION_OWNERSHIP=enforce           # refuse a caller whose identity does not match
SESSION_REQUIRE_PRINCIPAL=true      # and one who gives no identity at all
SESSION_HASH_IDS=true               # ids become s_<hex>; re-derives existing keys

# generate with: openssl rand -hex 32
SESSION_ID_SECRET=…
```

### Upgrading an existing application

`require_principal` ships off, so an application that does not yet call
`bindPrincipal` keeps working on upgrade. What it will hit is the *mismatch*
case: a caller that binds an identity not matching the stored owner is refused.

To see that coming rather than discover it in production:

```bash
SESSION_OWNERSHIP=audit
```

`audit` allows the call and reports it (a log line plus a
`session_ownership_*` metric), so you can measure what enforcement would break
before it breaks anything. Adopt `bindPrincipal` at your auth boundary, watch
the metric fall to zero, then return to `enforce`.

Then close the omission path, which the defaults leave open:

```bash
SESSION_REQUIRE_PRINCIPAL=true   # or SESSION_HASH_IDS=true: either one
```

### Hashing the ids

Off by default, because turning it on changes every derived key.

```bash
SESSION_HASH_IDS=true
SESSION_ID_SECRET=$(openssl rand -hex 32)
```

Determinism is preserved (the same identifiers still resolve to the same
session), but the id can no longer be computed from a user id, and user
identifiers stop appearing in Redis keys, log lines and traces.

The secret must be **identical in every process and stable across restarts**,
Python and TS workers included. It is a derivation parameter, not a per-process
random: a different value per worker splits one user's history across workers,
and changing it re-derives every id. Existing plaintext sessions migrate to
their new keys on first access.

It must also be **random**. A guessable value defeats the feature entirely:
every user of your system holds one matched pair (their own user id and their
own session id) and can brute-force the secret offline, with no rate limit and
no logs. Weak, short and placeholder values are refused at startup;
`CONTINUUM_ALLOW_INSECURE=1` downgrades that to a warning for local work.

### What this does not cover

Long-term memory (mem0) scopes by `user_id`, not by session, so it is unaffected
by ownership checks and by changes to the id scheme. Changing
`SESSION_ID_SECRET` costs you in-flight conversation history, never stored
memories.
