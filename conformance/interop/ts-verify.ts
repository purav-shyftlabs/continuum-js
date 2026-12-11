// Interop step 2 (spec 08 section 4.4): the TS SDK reads back what the other side wrote.
//   REDIS_HOST=localhost REDIS_PORT=6379 node conformance/interop/ts-verify.ts OUT_DIR
// Reads OUT_DIR/manifest.json (from py-write.py or ts-write.ts) and checks every session and trace
// through the SDK: same session id derived, same messages in order, same message_count, same trace
// dict. Exit 1 on any mismatch.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import { MANIFEST, type Manifest, sessionProvider, traceStore } from "./_shared.ts";

// JSON round trip: Python's to_dict() and the TS dicts compare as plain JSON (undefined dropped).
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

async function main(out: string): Promise<number> {
  const m = JSON.parse(readFileSync(join(out, MANIFEST), "utf8")) as Manifest;
  const errors: string[] = [];
  for (const s of m.sessions) {
    const provider = await sessionProvider(m.session_prefix, s.hashed ? m.secret : null);
    const sid = await provider.getOrCreateSession(null, s.user_id, s.conversation_id);
    if (sid !== s.session_id) errors.push(`session id ${sid} != ${s.session_id}`);
    const got = (await provider.getMessages(sid)).map((msg) => ChatMessage.toDict(msg));
    if (!isDeepStrictEqual(plain(got), plain(s.messages))) {
      errors.push(
        `${sid}: messages differ\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(s.messages)}`,
      );
    }
    const meta = await provider.getSessionMetadata(sid);
    if (meta?.messageCount !== s.messages.length) {
      errors.push(`${sid}: message_count ${meta?.messageCount} != ${s.messages.length}`);
    }
  }
  const store = traceStore(m.trace_prefix);
  for (const t of m.traces) {
    const got = await store.get(String(t.run_id));
    if (got === null || !isDeepStrictEqual(plain(got.toDict()), plain(t))) {
      errors.push(`trace ${String(t.run_id)}: differs or missing`);
    }
  }
  for (const e of errors) console.error(e);
  console.log(
    `ts-verify: ${m.sessions.length} sessions, ${m.traces.length} traces, ${errors.length} error(s)`,
  );
  return errors.length ? 1 : 0;
}

const [out] = process.argv.slice(2);
if (!out) {
  console.error("usage: ts-verify.ts OUT_DIR");
  process.exit(2);
}
// Exit explicitly: shared-service Redis clients stay open by design (SHARED_SERVICES_ENABLED).
main(out).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
