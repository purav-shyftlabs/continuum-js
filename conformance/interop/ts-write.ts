// Interop step 3 (spec 08 section 4.4): the TS SDK writes generated sessions and traces to Redis
// and a manifest.json in py-write.py's format, for py-verify.py to read back.
//   REDIS_HOST=localhost REDIS_PORT=6379 node conformance/interop/ts-write.ts OUT_DIR [SEED]
// Sessions go through RedisSessionProvider (plain and HMAC-hashed ids, tool-call and Unicode
// messages); traces are Python-generated trace dicts from the conformance fixtures, loaded and
// saved by the TS RedisTraceStore.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import { DecisionTrace } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import {
  MANIFEST,
  type Manifest,
  type ManifestSession,
  sessionProvider,
  traceStore,
} from "./_shared.ts";

const ID = fc.stringMatching(/^[a-z0-9_.@|-]{1,20}$/);
const text = fc.string({ unit: "grapheme", maxLength: 30 });
const message = fc.record(
  {
    role: fc.constantFrom("system", "user", "assistant", "tool", "function"),
    content: fc.option(text, { nil: null }),
    name: ID,
    tool_calls: fc.array(
      fc.record({
        id: ID.map((s) => `call_${s}`),
        type: fc.constant("function"),
        function: fc.record({ name: ID, arguments: fc.json() }),
      }),
      { maxLength: 2 },
    ),
    tool_call_id: ID.map((s) => `call_${s}`),
  },
  { requiredKeys: ["role"] },
);
const session = fc.record({
  user: ID,
  messages: fc.array(message, { minLength: 1, maxLength: 5 }),
});

async function main(out: string, seed: string): Promise<void> {
  const prefix = `interop:${seed}`;
  const secret = randomBytes(32).toString("hex");
  const samples = fc.sample(session, { seed: Number.parseInt(seed, 10) || 0, numRuns: 12 });
  const sessions: ManifestSession[] = [];
  for (const [i, s] of samples.entries()) {
    const hashed = i % 2 === 1;
    const provider = await sessionProvider(`${prefix}:session`, hashed ? secret : null);
    const conv = i % 3 === 0 ? null : `conv-${i}`;
    const sid = await provider.getOrCreateSession(null, s.user, conv);
    const messages = s.messages.map((m) => ChatMessage.parse(m));
    for (const m of messages) await provider.addMessage(sid, m);
    sessions.push({
      user_id: s.user,
      conversation_id: conv,
      hashed,
      session_id: sid,
      messages: messages.map((m) => ChatMessage.toDict(m)),
    });
  }
  const fixtures = JSON.parse(
    readFileSync(new URL("../fixtures/trace/decision-trace-v2.json", import.meta.url), "utf8"),
  ) as { input: Record<string, unknown> }[];
  const store = traceStore(`${prefix}:trace`);
  const traces: Record<string, unknown>[] = [];
  for (const c of fc.sample(fc.constantFrom(...fixtures), {
    seed: Number(seed) || 0,
    numRuns: 6,
  })) {
    const trace = DecisionTrace.fromDict(structuredClone(c.input));
    await store.save(trace);
    traces.push(trace.toDict());
  }
  const manifest: Manifest = {
    seed,
    session_prefix: `${prefix}:session`,
    trace_prefix: `${prefix}:trace`,
    secret,
    sessions,
    traces,
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`ts-write: ${sessions.length} sessions, ${traces.length} traces under ${prefix}`);
}

const [out, seed = String(randomBytes(4).readUInt32BE())] = process.argv.slice(2);
if (!out) {
  console.error("usage: ts-write.ts OUT_DIR [SEED]");
  process.exit(2);
}
// Exit explicitly: shared-service Redis clients stay open by design (SHARED_SERVICES_ENABLED).
main(out, seed).then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
