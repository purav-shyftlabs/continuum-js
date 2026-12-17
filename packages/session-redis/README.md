# @shyftlabs/continuum-session-redis

Redis session providers for `@shyftlabs/continuum-session`: every process that points at the same
Redis shares one session store.

```bash
npm install @shyftlabs/continuum-session @shyftlabs/continuum-session-redis ioredis     # or @upstash/redis on edge
```

| Entry | Provider | Name | Transport |
|---|---|---|---|
| `@shyftlabs/continuum-session-redis` | `RedisSessionProvider` | `"redis"` | ioredis (Node, Bun), optional peer `ioredis` |
| `@shyftlabs/continuum-session-redis/upstash` | `UpstashRedisSessionProvider` | `"upstash"` | Upstash REST (edge), optional peer `@upstash/redis` |

Importing an entry registers its provider name with `registerProvider`. The in-memory fallback
(`MemorySessionProvider`, `"memory"`) lives in `@shyftlabs/continuum-session`.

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

## Storage

- `{key_prefix}:{session_id}:metadata`: STRING, JSON of `SessionMetadata.toDict()`, TTL `ttl_seconds`
- `{key_prefix}:{session_id}:messages`: LIST of JSON `SessionMessage.toDict()` entries, RPUSH order, TTL `ttl_seconds`

Timestamps are written with millisecond precision (`...123000+00:00`); readers accept millisecond or
microsecond precision.

Provider methods: `new RedisSessionProvider(config, { autoInitialize, client })`,
`getOrCreateSession(sessionId, userId, conversationId)`, `addMessage(sessionId, message, { metadata })`,
`getMessages(sessionId, limit)`, `getSessionMetadata`, `updateSessionMetadata`, `clearSession`,
`deleteSession`, `close`, `aping()`, `lastProbeError`, `providerName`, `isInitialized`.

ioredis is loaded lazily: until the import settles, `initialize()` returns false without giving up,
and `aping()` (which the session client calls first) awaits it and initializes. `close()` keeps the
connection open while `SHARED_SERVICES_ENABLED` is true (the default).

Docs: [session.md](https://github.com/purav-shyftlabs/continuum-js/blob/main/docs/session.md). Licensed under the Apache License, Version 2.0.
