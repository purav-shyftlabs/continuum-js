"""Python half of the live session cross-runtime suite (spec 05 section 5.3, 05-WP8).

    REDIS_HOST=... REDIS_PORT=... REDIS_PASSWORD=... python3.13 conformance/interop/py-session.py < job.json

Driven by packages/session-redis/test/integration/cross-runtime.test.ts. Reads one JSON job on stdin
and prints one JSON result as the last line of stdout. Ops:

- write: {"prefix", "secret", "sessions": [{"user_id", "conversation_id", "custom",
          "messages": [{"message", "metadata"}]}]} -> {"session_ids": [...]}
- read: {"prefix", "secret", "sessions": [{"user_id", "conversation_id"}]}
        -> [{"session_id", "messages": [ChatMessage.to_dict()], "metadata": SessionMetadata.to_dict()}]
        (get_or_create_session first, so a hashed reader migrates a plaintext legacy session)
- reencode: {"metadata": [raw], "messages": [raw]} -> the same lists, each value parsed with
            from_dict and written back with json.dumps(to_dict()), as the provider does.
"""

from __future__ import annotations

import asyncio
import json
import sys

from _shared import session_provider

from continuum.llm.types import ChatMessage
from continuum.session.types import SessionMessage, SessionMetadata


async def write(job: dict) -> dict:
    provider = session_provider(job["prefix"], job["secret"])
    ids = []
    for s in job["sessions"]:
        sid = await provider.get_or_create_session(user_id=s["user_id"], conversation_id=s["conversation_id"])
        for m in s["messages"]:
            await provider.add_message(sid, ChatMessage(**m["message"]), metadata=m["metadata"])
        if s.get("custom"):
            meta = await provider.get_session_metadata(sid)
            meta.custom = s["custom"]
            await provider.update_session_metadata(sid, meta)
        ids.append(sid)
    await provider.close()
    return {"session_ids": ids}


async def read(job: dict) -> list:
    provider = session_provider(job["prefix"], job["secret"])
    out = []
    for s in job["sessions"]:
        sid = await provider.get_or_create_session(user_id=s["user_id"], conversation_id=s["conversation_id"])
        messages = [m.to_dict() for m in await provider.get_messages(sid)]
        meta = await provider.get_session_metadata(sid)
        out.append({"session_id": sid, "messages": messages, "metadata": meta.to_dict()})
    await provider.close()
    return out


def reencode(job: dict) -> dict:
    return {
        "metadata": [json.dumps(SessionMetadata.from_dict(json.loads(v)).to_dict()) for v in job["metadata"]],
        "messages": [json.dumps(SessionMessage.from_dict(json.loads(v)).to_dict()) for v in job["messages"]],
    }


async def main() -> None:
    job = json.load(sys.stdin)
    op = job["op"]
    result = reencode(job) if op == "reencode" else await {"write": write, "read": read}[op](job)
    # The SDK may log to stdout as well: the result is the last line.
    print("\n" + json.dumps(result))


if __name__ == "__main__":
    asyncio.run(main())
