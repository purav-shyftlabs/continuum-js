# @shyftlabs/continuum-session-redis

Redis session providers for `@shyftlabs/continuum-session`, byte-compatible with the Python SDK
(`continuum.session.providers.redis`): Python and TypeScript processes share one session store.

```bash
npm install @shyftlabs/continuum-session @shyftlabs/continuum-session-redis ioredis     # or @upstash/redis on edge
```


| Entry | Provider | Name | Transport |
|---|---|---|---|
| `@shyftlabs/continuum-session-redis` | `RedisSessionProvider` | `"redis"` | ioredis (Node, Bun), optional peer `ioredis` |
| `@shyftlabs/continuum-session-redis/upstash` | `UpstashRedisSessionProvider` | `"upstash"` | Upstash REST (edge), optional peer `@upstash/redis` |

Importing an entry registers its provider name with `registerProvider`, the way Python registers
`redis` when the `redis` package imports. The in-memory fallback (`MemorySessionProvider`, `"memory"`)
lives in `@shyftlabs/continuum-session`.

```ts
import { SessionConfig } from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "@shyftlabs/continuum-session-redis";

const provider = new RedisSessionProvider(new SessionConfig());
if (await provider.aping()) {
  const sessionId = await provider.getOrCreateSession(null, "user-123");
  await provider.addMessage(sessionId, { role: "user", content: "Hello" });
}
```

Upstash: pass a client built with `automaticDeserialization: false` (stored strings must stay
byte-identical), or let the provider build one from `UPSTASH_REDIS_REST_URL` /
`UPSTASH_REDIS_REST_TOKEN`:

```ts
import { Redis } from "@upstash/redis";
import { SessionConfig } from "@shyftlabs/continuum-session";
import { UpstashRedisSessionProvider } from "@shyftlabs/continuum-session-redis/upstash";

const url = process.env.UPSTASH_REDIS_REST_URL ?? "";
const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? "";
const client = new Redis({ url, token, automaticDeserialization: false });
const provider = new UpstashRedisSessionProvider(new SessionConfig({ provider: "upstash" }), { client });
```

## Storage (shared with Python)

- `{key_prefix}:{session_id}:metadata`: STRING, `json.dumps(SessionMetadata.to_dict())`, TTL `ttl_seconds`
- `{key_prefix}:{session_id}:messages`: LIST of `json.dumps(SessionMessage.to_dict())`, RPUSH order, TTL `ttl_seconds`

Command order and MULTI grouping follow spec 05 §3.3. Timestamps written by TS have millisecond
precision (`...123000+00:00`); both languages read either.

## Python → TypeScript names

| Python | TypeScript |
|---|---|
| `RedisSessionProvider(config, auto_initialize=True)` | `new RedisSessionProvider(config, { autoInitialize, client })` |
| `get_or_create_session(session_id, user_id, conversation_id)` | `getOrCreateSession(sessionId, userId, conversationId)` |
| `add_message(session_id, message, metadata=...)` | `addMessage(sessionId, message, { metadata })` |
| `get_messages(session_id, limit)` | `getMessages(sessionId, limit)` |
| `get_session_metadata` / `update_session_metadata` | `getSessionMetadata` / `updateSessionMetadata` |
| `clear_session` / `delete_session` / `close` | `clearSession` / `deleteSession` / `close` |
| `aping()` / `last_probe_error` | `aping()` / `lastProbeError` |
| `provider_name` / `is_initialized` | `providerName` / `isInitialized` |

ioredis is loaded lazily: until the import settles, `initialize()` returns false without giving up,
and `aping()` (which the session client calls first) awaits it and initializes. `close()` keeps the
connection open while `SHARED_SERVICES_ENABLED` is true (the default), as in Python.


Docs: [session.md](https://github.com/shyftlabs/continuum-ts/blob/main/docs/session.md). Licensed under the Apache License, Version 2.0.
