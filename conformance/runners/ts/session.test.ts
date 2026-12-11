// session conformance (spec 08 section 4.3.1) against @shyftlabs/continuum-session (05-WP1): id derivation,
// the HMAC, the Redis :metadata / :messages values and the key layout; and through the providers
// (05-WP6): legacy migration, malformed list entries and the sliding window, with "redis" over one
// shared ioredis-mock store (Python: fakeredis) and "memory" over one shared map.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import {
  type BaseSessionProvider,
  ChatMessage,
  computeSessionId,
  hashKey,
  legacySessionId,
  MemorySessionProvider,
  SessionConfig,
  SessionMessage,
  SessionMetadata,
  sessionMessagesKey,
  sessionMetadataKey,
} from "../../../packages/session/src/index.js"; // from src: the package exports point at dist
import { newMock, redisProvider } from "../../../packages/session-redis/test/unit/helpers.js"; // the shared Redis double
import { defineArea } from "./cases.js";

type Init = ConstructorParameters<typeof SessionConfig>[0];
type Store = ReturnType<typeof newMock> | MemorySessionProvider["_store"];

const newStore = (kind: string): Store => (kind === "memory" ? new Map() : newMock());

function provider(kind: string, store: Store, init: Init = {}): BaseSessionProvider {
  if (kind !== "memory") return redisProvider(store as ReturnType<typeof newMock>, init);
  const p = new MemorySessionProvider(new SessionConfig({ enabled: true, ...init }));
  p._store = store as MemorySessionProvider["_store"];
  return p;
}

const dicts = (ms: ChatMessage[]) => ms.map((m) => ChatMessage.toDict(m));

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
async function migration(i: any) {
  const store = newStore(i.provider);
  const hashed = provider(i.provider, store, {
    hash_session_ids: i.secret !== null,
    session_id_secret: i.secret,
  });
  const legacy = provider(i.provider, store);
  if (i.existing !== null) {
    const sid = await hashed.getOrCreateSession(null, i.user_id, i.conversation_id);
    for (const m of i.existing) await hashed.addMessage(sid, ChatMessage.parse(m));
  }
  const old = await legacy.getOrCreateSession(null, i.user_id, i.conversation_id);
  for (const m of i.legacy) await legacy.addMessage(old, ChatMessage.parse(m));
  const sid = await hashed.getOrCreateSession(null, i.user_id, i.conversation_id);
  const meta = await hashed.getSessionMetadata(sid);
  return {
    session_id: sid,
    messages: dicts(await hashed.getMessages(sid)),
    metadata: {
      session_id: meta?.sessionId,
      user_id: meta?.userId,
      conversation_id: meta?.conversationId,
      message_count: meta?.messageCount,
    },
    legacy_id: old,
    legacy_remains: old !== sid && (await legacy.getSessionMetadata(old)) !== null,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
async function malformed(i: any) {
  const store = newMock();
  const p = redisProvider(store);
  const sid = await p.getOrCreateSession("malformed");
  for (const entry of i.entries) await store.rpush(p._getSessionKey(sid), entry);
  return {
    messages: dicts(await p.getMessages(sid, i.limit)),
    llen: (await p.getSessionMetadata(sid))?.messageCount,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
async function window(i: any) {
  const p = provider(i.provider, newStore(i.provider), {
    max_messages: i.max_messages,
    sliding_window_trim_count: i.trim_count,
    message_limit_strategy: i.strategy,
  });
  const sid = await p.getOrCreateSession("window");
  let raised = null;
  for (let n = 0; n < i.n; n++) {
    try {
      await p.addMessage(sid, { role: i.roles[n % i.roles.length], content: `m${n}` });
    } catch (e) {
      raised = { at: n, error: (e as Error).name, message: (e as Error).message };
      break;
    }
  }
  return {
    contents: (await p.getMessages(sid, i.limit)).map((m) => m.content),
    message_count: (await p.getSessionMetadata(sid))?.messageCount,
    raised,
  };
}

/** Python errors keep their class name in `name`; the runner compares it as `pyName`. */
function py<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e as Error, { pyName: (e as Error).name });
  }
}

defineArea("session", {
  "identity-vectors": (i) =>
    py(() => ({
      session_id: computeSessionId(i.session_id, i.user_id, i.conversation_id, {
        secret: i.secret,
      }),
      legacy: legacySessionId(i.session_id, i.user_id, i.conversation_id),
    })),
  "identity-anonymous": (i) =>
    py(() => computeSessionId(null, i.user_id, i.conversation_id, { secret: i.secret })),
  "hash-key": (i) => hashKey(i.plaintext_key, i.secret),
  metadata: (i) => pyJsonDumps(SessionMetadata.fromDict(i).toDict()),
  messages: (i) => py(() => pyJsonDumps(SessionMessage.fromDict(i).toDict())),
  keys: (i) => {
    const config = new SessionConfig(
      i.ttl_seconds === null
        ? { key_prefix: i.key_prefix }
        : { key_prefix: i.key_prefix, ttl_seconds: i.ttl_seconds },
    );
    return {
      metadata: sessionMetadataKey(config.key_prefix, i.session_id),
      messages: sessionMessagesKey(config.key_prefix, i.session_id),
      ttl_seconds: config.ttl_seconds,
    };
  },
  "provider-migration": migration,
  "provider-malformed": malformed,
  "provider-window": window,
});
