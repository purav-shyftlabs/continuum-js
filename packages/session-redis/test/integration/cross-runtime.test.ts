// TS-only (spec 05 §5.3, 05-WP8): one live Redis shared by a real Python 2.1.0 process
// (conformance/interop/py-session.py) and this TS process. For each direction, the writer stores
// generated sessions and the reader gets the same session ids, messages, custom metadata and counts;
// both runtimes re-encode every raw Redis value to the same bytes (Python json.dumps ↔ pyJsonDumps);
// with "migrate" the writer uses plaintext ids and the hashed reader moves them to s_<hmac>, after
// which the writer (now hashed) finds the same session. Skips without .cache/py or a reachable Redis
// (SESSION_REDIS_HOST / SESSION_REDIS_PORT / SESSION_REDIS_PASSWORD, see live.ts).
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import {
  derivePlaintextKey,
  hashKey,
  SessionMessage,
  SessionMetadata,
} from "@shyftlabs/continuum-session";
import { test as it } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect } from "vitest";
import type { RedisSessionProvider } from "../../src/index.js";
import { LIVE, liveProvider, makeConfig, provider } from "./live.js";

type Dict = Record<string, unknown>;
interface SessionInput {
  user_id: string;
  conversation_id: string | null;
  custom: Dict;
  messages: { message: Dict; metadata: Dict }[];
}
interface ReadResult {
  session_id: string;
  messages: Dict[];
  metadata: Dict;
}
interface Raw {
  metadata: string[];
  messages: string[];
}
interface Runtime {
  write(prefix: string, secret: string | null, sessions: SessionInput[]): Promise<string[]>;
  read(prefix: string, secret: string | null, sessions: SessionInput[]): Promise<ReadResult[]>;
  reencode(raw: Raw): Promise<Raw>;
}

const ROOT = resolve(import.meta.dirname, "../../../..");
const PYTHON = resolve(ROOT, ".cache/py/bin/python");
const SCRIPT = resolve(ROOT, "conformance/interop/py-session.py");

function runPython(job: Dict): Promise<unknown> {
  return new Promise((ok, fail) => {
    const child = spawn(PYTHON, [SCRIPT], {
      cwd: resolve(ROOT, "conformance/interop"),
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        REDIS_HOST: LIVE.host,
        REDIS_PORT: String(LIVE.port),
        REDIS_PASSWORD: LIVE.password,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", fail);
    // The SDK logs to stdout too; the result is the last line.
    child.on("close", (code) => {
      try {
        if (code !== 0) throw new Error(`py-session.py exited ${code}\n${err}`);
        ok(JSON.parse(out.trimEnd().split("\n").at(-1) as string));
      } catch (e) {
        fail(e);
      }
    });
    child.stdin.end(JSON.stringify(job));
  });
}

const python: Runtime = {
  write: async (prefix, secret, sessions) =>
    ((await runPython({ op: "write", prefix, secret, sessions })) as { session_ids: string[] })
      .session_ids,
  read: async (prefix, secret, sessions) =>
    (await runPython({ op: "read", prefix, secret, sessions })) as ReadResult[],
  reencode: async (raw) => (await runPython({ op: "reencode", ...raw })) as Raw,
};

const tsProvider = (prefix: string, secret: string | null): Promise<RedisSessionProvider> =>
  provider(
    makeConfig({
      key_prefix: prefix,
      hash_session_ids: secret !== null,
      session_id_secret: secret,
    }),
  ).then(async (p) => {
    if (!(await p.aping())) throw new Error(`Redis unreachable: ${p.lastProbeError}`);
    return p;
  });

const typescript: Runtime = {
  async write(prefix, secret, sessions) {
    const p = await tsProvider(prefix, secret);
    const ids: string[] = [];
    for (const s of sessions) {
      const sid = await p.getOrCreateSession(null, s.user_id, s.conversation_id);
      for (const m of s.messages) {
        await p.addMessage(sid, ChatMessage.parse(m.message), { metadata: m.metadata });
      }
      if (Object.keys(s.custom).length) {
        const meta = (await p.getSessionMetadata(sid)) as SessionMetadata;
        meta.custom = s.custom;
        await p.updateSessionMetadata(sid, meta);
      }
      ids.push(sid);
    }
    return ids;
  },
  async read(prefix, secret, sessions) {
    const p = await tsProvider(prefix, secret);
    const out: ReadResult[] = [];
    for (const s of sessions) {
      const sid = await p.getOrCreateSession(null, s.user_id, s.conversation_id);
      const messages = (await p.getMessages(sid)).map((m) => plain(ChatMessage.toDict(m)) as Dict);
      const meta = (await p.getSessionMetadata(sid)) as SessionMetadata;
      out.push({ session_id: sid, messages, metadata: meta.toDict() });
    }
    return out;
  },
  reencode: async (raw) => ({
    metadata: raw.metadata.map((v) =>
      pyJsonDumps(SessionMetadata.fromDict(JSON.parse(v)).toDict()),
    ),
    messages: raw.messages.map((v) => pyJsonDumps(SessionMessage.fromDict(JSON.parse(v)).toDict())),
  }),
};

// JSON round trip drops undefined keys, as Python's to_dict omits None ones.
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

const ID = fc.stringMatching(/^[a-z0-9_.@|-]{1,20}$/);
const text = fc.oneof(fc.string({ maxLength: 30 }), fc.string({ unit: "grapheme", maxLength: 30 }));
// Non-integral floats only: JSON cannot tell 2.0 from 2 once JS has parsed it (spec 05 §3.2).
const value = fc.oneof(
  text,
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((x) => !Number.isInteger(x)),
);
const dict = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 8 }).filter((k) => k !== "__proto__"),
  value,
  { maxKeys: 3 },
);
const fn = fc.record({ name: ID, arguments: fc.json() });
const message = fc.record(
  {
    role: fc.constantFrom("system", "user", "assistant", "tool", "function"),
    content: fc.option(text, { nil: null }),
    name: ID,
    tool_calls: fc.array(
      fc.record({ id: ID.map((s) => `call_${s}`), type: fc.constant("function"), function: fn }),
      { maxLength: 2 },
    ),
    tool_call_id: ID.map((s) => `call_${s}`),
    function_call: fn,
  },
  { requiredKeys: ["role"] },
);
const sessions = fc.uniqueArray(
  fc.record({
    user_id: ID,
    conversation_id: fc.option(
      ID.map((s) => `conv-${s}`),
      { nil: null },
    ),
    custom: dict,
    messages: fc.array(fc.record({ message, metadata: dict }), { minLength: 1, maxLength: 4 }),
  }),
  { minLength: 1, maxLength: 3, selector: (s) => `${s.user_id}\0${s.conversation_id}` },
);

const legacyId = (s: SessionInput): string =>
  derivePlaintextKey(s.user_id, s.conversation_id) as string;

async function rawValues(prefix: string, ids: string[]): Promise<Raw> {
  const redis = (await tsProvider(prefix, null))._redis;
  if (!redis) throw new Error("Redis client not initialized");
  const raw: Raw = { metadata: [], messages: [] };
  for (const id of ids) {
    raw.metadata.push((await redis.get(`${prefix}:${id}:metadata`)) as string);
    raw.messages.push(...(await redis.lrange(`${prefix}:${id}:messages`, 0, -1)));
  }
  return raw;
}

const runtimes = { python, typescript };
const pythonReady = existsSync(PYTHON);

describe.skipIf(!pythonReady)("cross-runtime sessions on a shared Redis", () => {
  describe.each([
    ["python", "typescript"],
    ["typescript", "python"],
  ] as const)("%s writes, %s reads", (writerName, readerName) => {
    const writer = runtimes[writerName];
    const reader = runtimes[readerName];

    it.for(["plain", "hashed", "migrate"] as const)(
      "%s ids",
      { timeout: 300_000 },
      async (mode, { skip }) => {
        await liveProvider({ skip });
        await fc.assert(
          fc.asyncProperty(sessions, async (input) => {
            const prefix = `xrt:${randomUUID()}:session`;
            const secret = randomBytes(32).toString("hex");
            const ids = await writer.write(prefix, mode === "hashed" ? secret : null, input);
            expect(ids).toEqual(
              input.map((s) => (mode === "hashed" ? hashKey(legacyId(s), secret) : legacyId(s))),
            );

            // Every value the writer stored re-encodes to the same bytes in both runtimes.
            const raw = await rawValues(prefix, ids);
            expect(raw.messages).toHaveLength(input.flatMap((s) => s.messages).length);
            expect(await python.reencode(raw)).toEqual(raw);
            expect(await typescript.reencode(raw)).toEqual(raw);

            const got = await reader.read(prefix, mode === "plain" ? null : secret, input);
            for (const [i, s] of input.entries()) {
              const r = got[i] as ReadResult;
              expect(r.session_id).toBe(mode === "plain" ? ids[i] : hashKey(legacyId(s), secret));
              expect(r.messages).toEqual(
                s.messages.map((m) => plain(ChatMessage.toDict(ChatMessage.parse(m.message)))),
              );
              expect(r.metadata.session_id).toBe(r.session_id);
              expect(r.metadata.message_count).toBe(s.messages.length);
              expect(r.metadata.custom).toEqual(s.custom);
            }
            if (mode === "migrate") {
              // The legacy keys are gone and the writer, now hashed, sees the migrated session.
              const legacy = await rawValues(prefix, ids);
              expect(legacy.metadata.every((v) => v === null)).toBe(true);
              expect(legacy.messages).toEqual([]);
              const again = await writer.read(prefix, secret, input);
              expect(again.map((r) => [r.session_id, r.messages])).toEqual(
                got.map((r) => [r.session_id, r.messages]),
              );
            }
          }),
          // Each run spawns Python 2-4 times (seconds each on a loaded host).
          { numRuns: 2, endOnFailure: true },
        );
      },
    );
  });
});
