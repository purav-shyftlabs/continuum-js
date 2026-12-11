// TS-only: the session provider contract (spec 05 §6 WP6), one suite run against the in-memory,
// Redis (ioredis-mock) and Upstash (real @upstash/redis client over an emulated REST endpoint)
// providers, with generated messages, limits and identifiers.
import {
  type BaseSessionProvider,
  type ChatMessage,
  MemorySessionProvider,
  SessionMessageLimitError,
  SessionNotFoundError,
} from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { config, newMock, redisProvider, SECRET, upstashProvider } from "./helpers.js";

type Init = Parameters<typeof config>[0];
/** Returns a provider factory whose providers all share one fresh store. */
type Backend = () => (init?: Init) => BaseSessionProvider;

const memory: Backend = () => {
  let store: MemorySessionProvider["_store"] | undefined;
  return (init) => {
    const p = new MemorySessionProvider(config(init));
    store ??= p._store;
    p._store = store;
    return p;
  };
};
const redis: Backend = () => {
  const shared = newMock();
  return (init) => redisProvider(shared, init);
};
const upstash: Backend = () => {
  const shared = newMock();
  return (init) => upstashProvider(shared, init);
};

const role = fc.constantFrom("system", "user", "assistant", "tool") as fc.Arbitrary<
  ChatMessage["role"]
>;
const message: fc.Arbitrary<ChatMessage> = fc.record({
  role,
  content: fc.string({ maxLength: 40 }),
});
const ident = fc.stringMatching(/^[A-Za-z0-9_.@|-]{1,24}$/);
const RUNS = { numRuns: 15 };
const plain = (ms: ChatMessage[]) => ms.map((m) => ({ role: m.role, content: m.content }));

/** Python's turn limit: the last limit*2 messages, cut to the first user message. */
function turns(ms: ChatMessage[], limit: number): ChatMessage[] {
  if (!(limit > 0)) return ms;
  const sliced = ms.slice(-(limit * 2));
  const i = sliced.findIndex((m) => m.role === "user");
  return sliced.slice(i === -1 ? sliced.length : i);
}

describe.each([
  ["memory", memory],
  ["redis", redis],
  ["upstash", upstash],
] as const)("%s provider", (_name, backend) => {
  it("round-trips messages in order and counts them", async () => {
    await fc.assert(
      fc.asyncProperty(ident, fc.array(message, { maxLength: 12 }), async (user, ms) => {
        const p = backend()();
        const sid = await p.getOrCreateSession(null, user);
        expect(sid).toBe(`u:${user}`);
        for (const m of ms) await p.addMessage(sid, m);
        expect(plain(await p.getMessages(sid))).toEqual(plain(ms));
        expect((await p.getSessionMetadata(sid))?.messageCount).toBe(ms.length);
        expect(await p.getOrCreateSession(null, user)).toBe(sid);
      }),
      RUNS,
    );
  });

  it("applies the turn limit like Python", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(message, { maxLength: 12 }),
        fc.integer({ min: -2, max: 8 }),
        async (ms, limit) => {
          const p = backend()();
          const sid = await p.getOrCreateSession("explicit-id");
          for (const m of ms) await p.addMessage(sid, m);
          expect(plain(await p.getMessages(sid, limit))).toEqual(plain(turns(ms, limit)));
        },
      ),
      RUNS,
    );
  });

  it("sliding window drops the oldest trim_count messages at the limit", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 0, max: 7 }),
        fc.integer({ min: 0, max: 20 }),
        async (max, trim, n) => {
          const p = backend()({ max_messages: max, sliding_window_trim_count: trim });
          const sid = await p.getOrCreateSession("window");
          const model: string[] = [];
          for (let i = 0; i < n; i++) {
            if (model.length >= max) model.splice(0, trim);
            model.push(`m${i}`);
            await p.addMessage(sid, { role: "user", content: `m${i}` });
          }
          expect((await p.getMessages(sid)).map((m) => m.content)).toEqual(model);
          expect((await p.getSessionMetadata(sid))?.messageCount).toBe(model.length);
        },
      ),
      RUNS,
    );
  });

  it("error strategy refuses the message at the limit", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (max) => {
        const p = backend()({ max_messages: max, message_limit_strategy: "error" });
        const sid = await p.getOrCreateSession("limit");
        for (let i = 0; i < max; i++) await p.addMessage(sid, { role: "user", content: "x" });
        const err = await p.addMessage(sid, { role: "user", content: "x" }).catch((e) => e);
        expect(err).toBeInstanceOf(SessionMessageLimitError);
        expect(err.message).toBe(`Session message limit exceeded: ${max} >= ${max}`);
        expect([err.currentCount, err.maxMessages]).toEqual([max, max]);
        await p.clearSession(sid);
        await p.addMessage(sid, { role: "user", content: "after clear" });
        expect((await p.getSessionMetadata(sid))?.messageCount).toBe(1);
      }),
      RUNS,
    );
  });

  it("a missing session is not found", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (sid) => {
        const p = backend()();
        for (const op of [
          () => p.addMessage(sid, { role: "user", content: "x" }),
          () => p.getMessages(sid),
        ]) {
          const err = await op().catch((e) => e);
          expect(err).toBeInstanceOf(SessionNotFoundError);
          expect(err.message).toBe(`Session not found: ${sid}`);
        }
        expect(await p.getSessionMetadata(sid)).toBeNull();
        const other = backend()();
        const meta = await other.getSessionMetadata(await other.getOrCreateSession(sid));
        expect(await p.updateSessionMetadata(sid, meta!)).toBe(false);
      }),
      RUNS,
    );
  });

  it("clear keeps the session, delete removes it", async () => {
    await fc.assert(
      fc.asyncProperty(
        ident,
        fc.array(message, { minLength: 1, maxLength: 5 }),
        async (user, ms) => {
          const p = backend()();
          const sid = await p.getOrCreateSession(null, user, "conv");
          expect(sid).toBe(`c:conv:u:${user}`);
          for (const m of ms) await p.addMessage(sid, m);
          expect(await p.clearSession(sid)).toBe(true);
          expect(await p.getMessages(sid)).toEqual([]);
          const meta = await p.getSessionMetadata(sid);
          expect([meta?.messageCount, meta?.userId, meta?.conversationId]).toEqual([
            0,
            user,
            "conv",
          ]);
          expect(await p.deleteSession(sid)).toBe(true);
          expect(await p.getSessionMetadata(sid)).toBeNull();
        },
      ),
      RUNS,
    );
  });

  it("update_session_metadata persists custom fields", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(ident, fc.oneof(fc.string(), fc.integer(), fc.boolean())),
        async (custom) => {
          const p = backend()();
          const sid = await p.getOrCreateSession("meta");
          const meta = await p.getSessionMetadata(sid);
          meta!.custom = custom;
          expect(await p.updateSessionMetadata(sid, meta!)).toBe(true);
          expect((await p.getSessionMetadata(sid))?.custom).toEqual(custom);
        },
      ),
      RUNS,
    );
  });

  it("moves a legacy plaintext session under its hashed id", async () => {
    await fc.assert(
      fc.asyncProperty(
        ident,
        fc.option(ident, { nil: null }),
        fc.array(message, { minLength: 1, maxLength: 4 }),
        async (user, conv, ms) => {
          const make = backend();
          const legacy = make();
          const old = await legacy.getOrCreateSession(null, user, conv);
          for (const m of ms) await legacy.addMessage(old, m);
          const upgraded = make({ hash_session_ids: true, session_id_secret: SECRET });
          const sid = await upgraded.getOrCreateSession(null, user, conv);
          expect(sid).toMatch(/^s_[0-9a-f]{32}$/);
          expect(plain(await upgraded.getMessages(sid))).toEqual(plain(ms));
          expect((await upgraded.getSessionMetadata(sid))?.sessionId).toBe(sid);
          expect(await legacy.getSessionMetadata(old)).toBeNull();
        },
      ),
      RUNS,
    );
  });
});
