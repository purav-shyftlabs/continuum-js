"""Interop step 4 (spec 08 section 4.4): the Python SDK reads back what the other side wrote.

    REDIS_HOST=localhost REDIS_PORT=6379 python3.13 conformance/interop/py-verify.py OUT_DIR

Reads OUT_DIR/manifest.json (written by py-write.py or ts-write.ts) and checks every session and
trace through the SDK: same session id derived, same messages in order, same trace JSON. Exit 1
on any mismatch.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

from _shared import MANIFEST, session_provider, trace_store


async def main(out: Path) -> int:
    m = json.loads((out / MANIFEST).read_text())
    errors = []
    for s in m["sessions"]:
        provider = session_provider(m["session_prefix"], m["secret"] if s["hashed"] else None)
        sid = await provider.get_or_create_session(user_id=s["user_id"], conversation_id=s["conversation_id"])
        if sid != s["session_id"]:
            errors.append(f"session id {sid!r} != {s['session_id']!r}")
        got = [msg.to_dict() for msg in await provider.get_messages(sid)]
        if got != s["messages"]:
            errors.append(f"{sid}: messages differ\n  got  {got}\n  want {s['messages']}")
        meta = await provider.get_session_metadata(sid)
        if meta is None or meta.message_count != len(s["messages"]):
            errors.append(f"{sid}: message_count {meta and meta.message_count} != {len(s['messages'])}")
        await provider.close()
    store = trace_store(m["trace_prefix"])
    for t in m["traces"]:
        got = await store.get(t["run_id"])
        if got is None or got.to_dict() != t:
            errors.append(f"trace {t['run_id']}: differs or missing")
    for e in errors:
        print(e, file=sys.stderr)
    print(f"py-verify: {len(m['sessions'])} sessions, {len(m['traces'])} traces, {len(errors)} error(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(Path(sys.argv[1]))))
