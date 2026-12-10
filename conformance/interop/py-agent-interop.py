"""Agent-state interop (spec 01 section 6 WP8): RunState, session messages and decision traces
shared between the Python and TS SDKs on one real Redis.

    REDIS_HOST=localhost REDIS_PORT=6379 CONTINUUM_ALLOW_INSECURE=1 PYTHONDONTWRITEBYTECODE=1 \\
      .cache/py/bin/python conformance/interop/py-agent-interop.py write OUT_DIR [SEED]
    ... py-agent-interop.py verify OUT_DIR
    ... py-agent-interop.py trace RUN_ID [RUN_ID ...]
    ... py-agent-interop.py golden packages/agent/test/golden/session-save.json   # offline, no Redis

``write`` saves generated run states through ``RunStateManager`` and session messages through
``SessionService.save_messages`` (with a ``tool_execution_summary``), then writes OUT_DIR/agent.json:
for every item the ``to_dict()`` that must read back and the raw Redis value. ``verify`` reads an
agent.json written by either language and checks each item through the SDK: the loaded dict equals
it and re-serialises to the same bytes. ``trace`` prints, per run id, the stored decision trace
normalized as workflow_e2e.py does and whether ``json.dumps(to_dict())`` equals the stored bytes.
``golden`` writes the offline golden vectors of ``SessionService.save_messages``: the session-client
calls it makes and the stored SessionMessage bytes (fixed timestamps), for
packages/agent/test/unit/session-save-golden.test.ts.
The TS side is conformance/interop/agent-state.test.ts and trace-patterns.test.ts.
"""

from __future__ import annotations

import asyncio
import json
import random
import sys
from pathlib import Path

import _shared  # noqa: F401  (SDK and generator paths)
from _shared import HOST, PASSWORD, PORT
from generate_pycompat import rand_str
from generate_run_state import rand_state
from generate_session import rand_message

from continuum.agent.base import BaseAgent
from continuum.agent.config import AgentConfig, AgentMemoryConfig
from continuum.agent.persistence.state import RunStateManager
from continuum.agent.services.session_service import SessionService
from continuum.agent.trace.config import get_trace_store
from continuum.agent.types import RunState, ToolExecutionSummary
from continuum.session.client import SessionClient
from continuum.session.config import SessionConfig
from continuum.session.types import SessionMessage
from continuum.session.providers.redis import RedisSessionProvider

OUT = "agent.json"
N = 8


def redis_client():
    import redis.asyncio as redis

    return redis.Redis(host=HOST, port=PORT, password=PASSWORD, decode_responses=True)


def states() -> RunStateManager:
    return RunStateManager(redis_host=HOST, redis_port=PORT, redis_password=PASSWORD)


def sessions(prefix: str) -> SessionClient:
    config = SessionConfig(enabled=True, redis_host=HOST, redis_port=PORT, redis_password=PASSWORD,
                           key_prefix=prefix, require_principal=False)
    return SessionClient(session_config=config, provider=RedisSessionProvider(config))


def summary(r: random.Random) -> dict:
    s = ToolExecutionSummary()
    # Latencies never round to an integral float: JS cannot tell 1.0 from 1 (spec 03 section 4.16),
    # so a re-serialised 1.0 would differ by bytes. Fractions .11/.13/.17 keep every sum non-integral.
    for _ in range(r.randint(1, 5)):
        latency = r.randint(0, 10**6) + r.choice([0.11, 0.13, 0.17])
        s.add_tool_execution(r.choice(["search", "get_cart", rand_str(r, 6) or "t"]), latency,
                             r.choice([None, "", "shop-mcp", "crm"]), r.random() < 0.6,
                             r.choice([None, "", rand_str(r, 150)]))
    if r.random() < 0.5:
        s.set_auth_info(rand_str(r, 10) or None, r.choice([None, rand_str(r, 30)]), "bearer")
    return s.to_dict()


def agent() -> BaseAgent:
    return BaseAgent(name="interop-agent", instructions="x",
                     memory_config=AgentMemoryConfig(search_memories=False, store_memories=False),
                     config=AgentConfig(log_to_session=True))


async def write(out: Path, seed: str) -> None:
    r = random.Random(seed)
    prefix = f"interop-agent:{seed}"
    manager = states()
    run_states = []
    for _ in range(N):
        state = RunState.from_dict(rand_state(r, prefix="run"))
        await manager.save(state)  # stamps updated_at
        raw = manager._redis.get(f"{RunStateManager.KEY_PREFIX}:{state.run_id}")
        run_states.append({"state": state.to_dict(), "raw": raw})
    client = sessions(prefix)
    service = SessionService(session_client=client)
    redis = redis_client()
    saved = []
    for _ in range(N):
        user = f"user-{r.randint(1, 10**6)}"
        sid = await client.get_or_create_session(user_id=user)
        messages = [{"role": "user", "content": rand_str(r, 30) or "hi"}]
        messages += [rand_message(r) for _ in range(r.randint(0, 4))]
        messages.append({"role": "assistant", "content": rand_str(r, 40) or "ok"})
        await service.save_messages(agent(), messages, 0, sid, tool_execution_summary=summary(r),
                                    run_id=f"run_{r.getrandbits(64):016x}")
        raw = await redis.lrange(f"{prefix}:{sid}:messages", 0, -1)
        saved.append({"session_id": sid, "entries": [json.loads(x) for x in raw], "raw": raw})
    await redis.aclose()
    doc = {"seed": seed, "session_prefix": prefix, "run_states": run_states, "sessions": saved}
    out.mkdir(parents=True, exist_ok=True)
    (out / OUT).write_text(json.dumps(doc, indent=2) + "\n")
    print(f"py-agent-interop write: {len(run_states)} run states, {len(saved)} sessions under {prefix}")


async def verify(out: Path) -> int:
    doc = json.loads((out / OUT).read_text())
    errors = []
    manager = states()
    for item in doc["run_states"]:
        want = item["state"]
        got = await manager.load(want["run_id"])
        if got is None or got.to_dict() != want:
            errors.append(f"run state {want['run_id']}: differs or missing")
        elif json.dumps(got.to_dict()) != item["raw"]:
            errors.append(f"run state {want['run_id']}: re-serialised bytes differ")
    redis = redis_client()
    for s in doc["sessions"]:
        raw = await redis.lrange(f"{doc['session_prefix']}:{s['session_id']}:messages", 0, -1)
        if raw != s["raw"]:
            errors.append(f"session {s['session_id']}: stored entries differ from the writer's")
        for entry, want in zip(raw, s["entries"], strict=False):
            msg = SessionMessage.from_dict(json.loads(entry))
            if msg.to_dict() != want or json.dumps(msg.to_dict()) != entry:
                errors.append(f"session {s['session_id']}: entry does not round-trip: {entry}")
        if not any("tool_execution_summary" in e["metadata"] for e in s["entries"]):
            errors.append(f"session {s['session_id']}: no tool_execution_summary")
        got = await sessions(doc["session_prefix"]).get_conversation_history(s["session_id"])
        if [m.to_dict() for m in got] != [e["message"] for e in s["entries"]]:
            errors.append(f"session {s['session_id']}: history differs")
    await redis.aclose()
    for e in errors:
        print(e, file=sys.stderr)
    print(f"py-agent-interop verify: {len(doc['run_states'])} run states, {len(doc['sessions'])} sessions, "
          f"{len(errors)} error(s)")
    return 1 if errors else 0


async def traces(run_ids: list[str]) -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "e2e"))
    from workflow_e2e import normalize

    store = get_trace_store()
    redis = redis_client()
    out = {}
    for run_id in run_ids:
        trace = await store.get(run_id)
        raw = await redis.get(f"orchestrator:trace:{run_id}")
        out[run_id] = None if trace is None else {
            "trace": json.dumps(normalize(trace.to_dict()), ensure_ascii=False, sort_keys=True),
            "bytes_equal": json.dumps(trace.to_dict()) == raw}
    await redis.aclose()
    print(json.dumps(out))


class RecordingSessionClient:
    """The session client surface save_messages uses, recording each add_message call."""

    is_enabled = True

    def __init__(self) -> None:
        self.calls: list[dict] = []

    async def add_message(self, session_id, message, agent_id=None, store_in_memory=False, metadata=None, **_):
        self.calls.append({"session_id": session_id, "message": message.to_dict(), "agent_id": agent_id,
                           "store_in_memory": store_in_memory, "metadata": metadata})


async def golden(path: Path, seed: str) -> None:
    import datetime as dt

    from continuum.llm.types import ChatMessage

    r = random.Random(seed)
    cases = []
    for _ in range(40):
        messages = [rand_message(r) for _ in range(r.randint(0, 6))]
        if r.random() < 0.8:
            messages.append({"role": "assistant", "content": rand_str(r, 40)})
        inp = {"messages": messages, "user_message_index": r.randint(0, 2),
               "session_id": r.choice(["", "u:user-1", rand_str(r, 12)]),
               "run_id": r.choice([None, f"run_{r.getrandbits(64):016x}"]),
               "tool_execution_summary": summary(r) if r.random() < 0.8 else None,
               "store_memories": r.random() < 0.5,
               "timestamp": dt.datetime(2026, r.randint(1, 12), r.randint(1, 28), r.randint(0, 23), r.randint(0, 59),
                                        r.randint(0, 59), r.choice([0, r.randint(1, 999999)]), tzinfo=dt.UTC).isoformat()}
        client = RecordingSessionClient()
        a = BaseAgent(name="interop-agent", instructions="x",
                      memory_config=AgentMemoryConfig(search_memories=False, store_memories=inp["store_memories"]))
        await SessionService(session_client=client).save_messages(
            a, messages, inp["user_message_index"], inp["session_id"],
            tool_execution_summary=inp["tool_execution_summary"], run_id=inp["run_id"])
        stamp = dt.datetime.fromisoformat(inp["timestamp"])
        raw = [json.dumps(SessionMessage(message=ChatMessage(**c["message"]), timestamp=stamp,
                                         metadata=c["metadata"]).to_dict()) for c in client.calls]
        cases.append({"input": inp, "expected": {"calls": client.calls, "raw": raw}})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"generated_by": "conformance/interop/py-agent-interop.py golden", "seed": seed,
                                "cases": cases}, indent=1) + "\n")
    print(f"py-agent-interop golden: {len(cases)} cases -> {path}")


def main() -> int:
    cmd, *args = sys.argv[1:]
    if cmd == "write":
        asyncio.run(write(Path(args[0]), args[1] if len(args) > 1 else str(random.getrandbits(32))))
        return 0
    if cmd == "verify":
        return asyncio.run(verify(Path(args[0])))
    if cmd == "golden":
        asyncio.run(golden(Path(args[0]), args[1] if len(args) > 1 else "20261211"))
        return 0
    if cmd == "trace":
        asyncio.run(traces(args))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
