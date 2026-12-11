// TS-only: the exact Redis command order and MULTI grouping of spec 05 §3.3, recorded through a
// RedisLike wrapper over ioredis-mock, for generated ids, limits and message counts.
import { SessionConnectionError, SessionNotFoundError } from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fromIoredis, type RedisLike, RedisSessionProvider } from "../../src/index.js";
import { config, newMock, SECRET } from "./helpers.js";

type Cmd = [string, ...unknown[]];

/** Records every command; a transaction is one ["multi", [...queued commands]] entry. */
function recording(inner: RedisLike): { redis: RedisLike; log: Cmd[] } {
  const log: Cmd[] = [];
  const rec =
    (name: keyof RedisLike) =>
    (...args: unknown[]) => {
      log.push([name, ...args]);
      return (inner[name] as (...a: unknown[]) => unknown)(...args);
    };
  const redis = {
    ...Object.fromEntries(
      (
        [
          "get",
          "set",
          "exists",
          "rename",
          "llen",
          "ltrim",
          "lrange",
          "del",
          "ping",
          "close",
        ] as const
      ).map((n) => [n, rec(n)]),
    ),
    multi() {
      const tx = inner.multi();
      const queued: Cmd[] = [];
      log.push(["multi", queued]);
      const wrap = {
        set(...a: [string, string, number]) {
          queued.push(["set", ...a]);
          tx.set(...a);
          return wrap;
        },
        expire(...a: [string, number]) {
          queued.push(["expire", ...a]);
          tx.expire(...a);
          return wrap;
        },
        rpush(...a: [string, string]) {
          queued.push(["rpush", ...a]);
          tx.rpush(...a);
          return wrap;
        },
        del(...a: string[]) {
          queued.push(["del", ...a]);
          tx.del(...a);
          return wrap;
        },
        exec: () => tx.exec(),
      };
      return wrap;
    },
  } as unknown as RedisLike;
  return { redis, log };
}

function setup(init: Parameters<typeof config>[0] = {}) {
  const { redis, log } = recording(fromIoredis(newMock()));
  const p = new RedisSessionProvider(config({ ttl_seconds: 77, ...init }), { client: redis });
  const keys = (sid: string) => [p._getMetadataKey(sid), p._getSessionKey(sid)] as const;
  return { p, log, keys };
}

const A = expect.any(String);
const ident = fc.stringMatching(/^[A-Za-z0-9_.@|-]{1,20}$/);
const RUNS = { numRuns: 15 };

describe("command sequences (spec 05 §3.3)", () => {
  it("get_or_create: GET, SET EX NX on create; GET, MULTI{SET EX, EXPIRE} on reuse", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (user) => {
        const { p, log, keys } = setup();
        const sid = await p.getOrCreateSession(null, user);
        const [meta, msgs] = keys(sid);
        expect(log).toEqual([
          ["get", meta],
          ["set", meta, A, { ex: 77, nx: true }],
        ]);
        log.length = 0;
        await p.getOrCreateSession(null, user);
        expect(log).toEqual([
          ["get", meta],
          [
            "multi",
            [
              ["set", meta, A, 77],
              ["expire", msgs, 77],
            ],
          ],
        ]);
      }),
      RUNS,
    );
  });

  it("get_or_create: a lost SET NX race refreshes both TTLs in one MULTI", async () => {
    const { p, log, keys } = setup();
    const [meta, msgs] = keys("raced");
    const realGet = p._redis!.get;
    // The winner writes between our GET and our SET NX.
    p._redis!.get = async (k) => {
      const v = await realGet(k);
      await p._redis!.set(meta, "{}", { ex: 1 });
      return v;
    };
    await p.getOrCreateSession("raced");
    expect(log.slice(-2)).toEqual([
      ["set", meta, A, { ex: 77, nx: true }],
      [
        "multi",
        [
          ["expire", meta, 77],
          ["expire", msgs, 77],
        ],
      ],
    ]);
  });

  it("legacy migration: EXISTS, RENAME meta, EXISTS, RENAME msgs, GET, SET EX, then GET", async () => {
    await fc.assert(
      fc.asyncProperty(ident, async (user) => {
        const shared = newMock();
        const legacy = new RedisSessionProvider(config({ ttl_seconds: 77 }), {
          client: fromIoredis(shared),
        });
        const old = await legacy.getOrCreateSession(null, user);
        await legacy.addMessage(old, { role: "user", content: "x" });
        const { redis, log } = recording(fromIoredis(shared));
        const p = new RedisSessionProvider(
          config({ ttl_seconds: 77, hash_session_ids: true, session_id_secret: SECRET }),
          { client: redis },
        );
        const sid = await p.getOrCreateSession(null, user);
        const [meta, msgs] = [p._getMetadataKey(sid), p._getSessionKey(sid)];
        const [oldMeta, oldMsgs] = [p._getMetadataKey(old), p._getSessionKey(old)];
        expect(log).toEqual([
          ["get", meta],
          ["exists", oldMeta],
          ["rename", oldMeta, meta],
          ["exists", oldMsgs],
          ["rename", oldMsgs, msgs],
          ["get", meta],
          ["set", meta, A, { ex: 77 }],
          ["get", meta],
          [
            "multi",
            [
              ["set", meta, A, 77],
              ["expire", msgs, 77],
            ],
          ],
        ]);
      }),
      RUNS,
    );
  });

  it("add_message: GET, LLEN, [LTRIM, LLEN], MULTI{RPUSH, EXPIRE}, then SET EX outside it", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 3 }),
        async (max, trim) => {
          const { p, log, keys } = setup({ max_messages: max, sliding_window_trim_count: trim });
          const sid = await p.getOrCreateSession("s");
          const [meta, msgs] = keys(sid);
          for (let i = 0; i <= max; i++) {
            log.length = 0;
            await p.addMessage(sid, { role: "user", content: `m${i}` });
            const atLimit = i === max;
            expect(log).toEqual([
              ["get", meta],
              ["llen", msgs],
              ...(atLimit
                ? [
                    ["ltrim", msgs, trim, -1],
                    ["llen", msgs],
                  ]
                : []),
              [
                "multi",
                [
                  ["rpush", msgs, A],
                  ["expire", msgs, 77],
                ],
              ],
              ["set", meta, A, { ex: 77 }],
            ]);
          }
        },
      ),
      RUNS,
    );
  });

  it("get_messages always refreshes in one MULTI, even when empty", async () => {
    const { p, log, keys } = setup();
    const sid = await p.getOrCreateSession("s");
    const [meta, msgs] = keys(sid);
    log.length = 0;
    expect(await p.getMessages(sid)).toEqual([]);
    expect(log).toEqual([
      ["get", meta],
      ["lrange", msgs, 0, -1],
      [
        "multi",
        [
          ["set", meta, A, 77],
          ["expire", msgs, 77],
        ],
      ],
    ]);
  });

  it("metadata, update, clear and delete", async () => {
    const { p, log, keys } = setup();
    const sid = await p.getOrCreateSession("s");
    const [meta, msgs] = keys(sid);
    const run = async (fn: () => Promise<unknown>) => {
      log.length = 0;
      await fn();
      return [...log];
    };
    const metadata = await p.getSessionMetadata(sid);
    expect(await run(() => p.getSessionMetadata(sid))).toEqual([
      ["get", meta],
      ["llen", msgs],
    ]);
    expect(await run(() => p.updateSessionMetadata(sid, metadata!))).toEqual([
      ["exists", meta],
      [
        "multi",
        [
          ["set", meta, A, 77],
          ["expire", msgs, 77],
        ],
      ],
    ]);
    expect(await run(() => p.clearSession(sid))).toEqual([
      ["get", meta],
      [
        "multi",
        [
          ["del", msgs],
          ["set", meta, A, 77],
        ],
      ],
    ]);
    expect(await run(() => p.deleteSession(sid))).toEqual([["del", msgs, meta]]);
    expect(await run(() => p.clearSession(sid))).toEqual([
      ["get", meta],
      ["del", msgs],
    ]);
  });

  it("errors: not found stays typed, a failed command becomes SessionConnectionError", async () => {
    const { p } = setup();
    await expect(p.addMessage("missing", { role: "user", content: "x" })).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    p._redis!.get = async () => {
      throw new Error("READONLY You can't write against a read only replica.");
    };
    const err = await p.getMessages("missing").catch((e) => e);
    expect(err).toBeInstanceOf(SessionConnectionError);
    expect(err.message).toBe(
      "Failed to get messages from session: READONLY You can't write against a read only replica.",
    );
  });
});
