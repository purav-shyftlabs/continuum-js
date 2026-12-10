"""Interop step 1 (spec 08 section 4.4): the Python SDK writes sessions and traces to Redis.

    REDIS_HOST=localhost REDIS_PORT=6379 python3.13 conformance/interop/py-write.py OUT_DIR [SEED]

Writes generated sessions (plain and HMAC-hashed ids, tool-call messages) through
RedisSessionProvider and decision traces through RedisTraceStore, then records what it wrote in
OUT_DIR/manifest.json for ts-verify.ts (and py-verify.py) to read back.
"""

from __future__ import annotations

import asyncio
import json
import random
import sys
from pathlib import Path

from _shared import MANIFEST, session_provider, trace_store
from generate_session import rand_message
from generate_trace import rand_trace

from continuum.agent.trace.types import DecisionTrace
from continuum.llm.types import ChatMessage

ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-_.@|"


async def main(out: Path, seed: str) -> None:
    r = random.Random(seed)
    prefix = f"interop:{seed}"
    secret = "%064x" % r.getrandbits(256)
    sessions = []
    for i in range(12):
        hashed = i % 2 == 1
        provider = session_provider(f"{prefix}:session", secret if hashed else None)
        user = "".join(r.choice(ID_CHARS) for _ in range(r.randint(1, 20)))
        conv = r.choice([None, f"conv-{i}"])
        sid = await provider.get_or_create_session(user_id=user, conversation_id=conv)
        messages = [ChatMessage(**rand_message(r)) for _ in range(r.randint(1, 5))]
        for m in messages:
            await provider.add_message(sid, m)
        sessions.append({"user_id": user, "conversation_id": conv, "hashed": hashed, "session_id": sid,
                         "messages": [m.to_dict() for m in messages]})
        await provider.close()
    store = trace_store(f"{prefix}:trace")
    traces = []
    for _ in range(6):
        trace = DecisionTrace.from_dict(rand_trace(r))
        await store.save(trace)
        traces.append(trace.to_dict())
    manifest = {"seed": seed, "session_prefix": f"{prefix}:session", "trace_prefix": f"{prefix}:trace",
                "secret": secret, "sessions": sessions, "traces": traces}
    out.mkdir(parents=True, exist_ok=True)
    (out / MANIFEST).write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"py-write: {len(sessions)} sessions, {len(traces)} traces under {prefix}")


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) > 2 else str(random.getrandbits(32))))
