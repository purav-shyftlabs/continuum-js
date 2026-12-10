"""Python half of the shared-Qdrant mem0 experiment (spec 05 section 4.6 item 6, 05-WP8).

    QDRANT_HOST=... QDRANT_PORT=... python3.13 conformance/interop/py-mem0.py < job.json

Driven by packages/memory-mem0/test/integration/cross-runtime.test.ts. A MemoryClient on one Qdrant
collection, infer=False (no LLM call) and the embedder replaced by fake_embed (the TS test uses the
same function), so no API key or model is needed. Reads one JSON job on stdin and prints one JSON
result as the last line of stdout. Ops:

- write: {"collection", "isolation", "rows": [{"text", "scope_id"}]} -> {"ids": [...]}
- read: {"collection", "isolation", "scope_id", "query"} -> {"get_all": [MemoryEntry.to_dict()],
        "search": [MemoryEntry.to_dict()]}

isolation is a MemoryClient memory_isolation mode (user, agent or conversation); scope_id is the
identifier that mode requires (stored as user_id, agent_id or run_id).
"""

from __future__ import annotations

import asyncio
import json
import os
import sys

sys.dont_write_bytecode = True
_src = os.environ.get("CONTINUUM_PY_SRC")
if _src:
    sys.path.insert(0, _src)

from continuum.memory.client import MemoryClient  # noqa: E402
from continuum.memory.config import MemoryConfig  # noqa: E402

DIMS = 8
SCOPE_KWARG = {"user": "user_id", "agent": "agent_id", "conversation": "conversation_id"}


def fake_embed(text, *_args, **_kwargs):
    """Deterministic 8-dim vector: 1 + count of code points with ord % 8 == i."""
    v = [1.0] * DIMS
    for ch in text:
        v[ord(ch) % DIMS] += 1.0
    return v


def client(collection: str, isolation: str) -> MemoryClient:
    config = MemoryConfig(
        enabled=True,
        vector_store_provider="qdrant",
        qdrant_host=os.environ.get("QDRANT_HOST", "localhost"),
        qdrant_port=int(os.environ.get("QDRANT_PORT", "6333")),
        qdrant_collection=collection,
        embedding_dims=DIMS,
        embedder_api_key="unused-fake-embedder",
        memory_isolation=isolation,
        history_db_path=os.environ["MEM0_HISTORY_DB"],
    )
    c = MemoryClient(config=config)
    memory = c.provider._sync_memory
    memory.embedding_model.embed = fake_embed
    return c


async def write(job: dict) -> dict:
    c = client(job["collection"], job["isolation"])
    kwarg = SCOPE_KWARG[job["isolation"]]
    ids = []
    for row in job["rows"]:
        result = await c.add(row["text"], infer=False, **{kwarg: row["scope_id"]})
        ids.extend(r["id"] for r in result.results)
    return {"ids": ids}


async def read(job: dict) -> dict:
    c = client(job["collection"], job["isolation"])
    scope = {SCOPE_KWARG[job["isolation"]]: job["scope_id"]}
    entries = await c.get_all(**scope)
    found = await c.search(job["query"], limit=10, **scope)
    return {
        "get_all": [e.to_dict() for e in entries],
        "search": [r.to_dict() for r in found.results],
    }


async def main() -> None:
    job = json.load(sys.stdin)
    result = await {"write": write, "read": read}[job["op"]](job)
    print("\n" + json.dumps(result, default=str))


if __name__ == "__main__":
    asyncio.run(main())
