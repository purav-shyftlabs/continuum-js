"""Generate conformance/fixtures/run-state/*.json from the real RunStateManager (02-WP2).

The manager runs over a recording Redis double, so each case holds the exact commands (keys, TTLs
and the run-state JSON bytes) Python sends. `RunState.update_timestamp` is frozen so the bytes are
deterministic; the TS adapter freezes it the same way.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_run_state.py
"""

from __future__ import annotations

import asyncio
import fnmatch
import json
from unittest import mock

from _common import FIXTURES, case, run
from generate_agent import AGENTS, int_usage, opt, rand_handoff, rand_messages
from generate_pycompat import rand_key, rand_str, rand_value

from continuum.agent.persistence.state import RunStateManager
from continuum.agent.types import RunState, RunStatus

OUT = FIXTURES
N = 30
AREA = "run-state"


class RecordingRedis:
    """The redis-py calls RunStateManager makes, on a dict, logging every write."""

    def __init__(self, data: dict[str, str] | None = None):
        self.data = dict(data or {})
        self.sets: dict[str, set] = {}
        self.log: list[list] = []

    def setex(self, key, ttl, value):
        self.log.append(["setex", key, ttl, value])
        self.data[key] = value

    def sadd(self, key, member):
        self.log.append(["sadd", key, member])
        self.sets.setdefault(key, set()).add(member)

    def expire(self, key, ttl):
        self.log.append(["expire", key, ttl])

    def get(self, key):
        self.log.append(["get", key])
        return self.data.get(key)

    def keys(self, pattern):
        return sorted(k for k in self.data if fnmatch.fnmatchcase(k, pattern))


def manager(redis: RecordingRedis, ttl: int) -> RunStateManager:
    m = RunStateManager(state_ttl=ttl, auto_initialize=False)
    m._redis = redis
    m._initialized = True
    return m


def rand_state(r, prefix="run") -> dict:
    d = {"run_id": f"{prefix}_%016x" % r.getrandbits(64),
         "session_id": r.choice([None, "", rand_str(r, 12)]), "user_id": r.choice([None, "", rand_str(r, 12)]),
         "current_agent": r.choice(AGENTS), "agent_stack": r.sample(AGENTS, r.randint(0, 3)),
         "entry_agent": r.choice(AGENTS), "messages": rand_messages(r),
         "pending_tool_calls": [{"id": rand_str(r, 6)}] * r.randint(0, 2),
         "handoff_chain": [rand_handoff(r) for _ in range(r.randint(0, 1))],
         "current_handoff": opt(r, rand_handoff(r), 0.2), "status": r.choice(list(RunStatus)).value,
         "turn_count": r.randint(0, 30), "max_turns": r.choice([25, r.randint(1, 100)]),
         "metadata": {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))},
         "trace_id": opt(r, "%032x" % r.getrandbits(128)), "parent_span_id": opt(r, rand_str(r, 8))}
    d.update(created_at="2024-05-06T07:08:09.123456+00:00", updated_at="2024-05-06T07:08:10+00:00",
             usage=int_usage(r))
    return json.loads(json.dumps(RunState.from_dict(d).to_dict()))  # the to_dict shape


def frozen():
    return mock.patch.object(RunState, "update_timestamp", lambda self: None)


def do_save(i: dict) -> list:
    redis = RecordingRedis()
    with frozen():
        asyncio.run(manager(redis, i["ttl"]).save(RunState.from_dict(i["state"])))
    return redis.log


def do_update_status(i: dict) -> dict:
    redis = RecordingRedis(i["stored"])
    with frozen():
        out = asyncio.run(manager(redis, i["ttl"]).update_status(i["run_id"], RunStatus(i["status"]), i["error"]))
    return {"commands": redis.log, "returned": None if out is None else out.to_dict()}


def do_list_active(i: dict) -> list:
    redis = RecordingRedis(i["stored"])
    states = asyncio.run(manager(redis, 60).list_active())
    return sorted(s.run_id for s in states)


def gen_save(r):
    out = []
    for i in range(N):
        inp = {"state": rand_state(r), "ttl": r.choice([86400, r.randint(1, 10**6)])}
        out.append(case(AREA, "save", i, "derive", "json-ordered", inp, do_save(inp),
                        "Redis commands of RunStateManager.save: setex, then session index, then user index"))
    return out


def gen_update_status(r):
    out = []
    for i in range(N):
        s = rand_state(r)
        stored = {f"{RunStateManager.KEY_PREFIX}:{s['run_id']}": json.dumps(s)} if r.random() < 0.8 else {}
        inp = {"stored": stored, "run_id": s["run_id"], "status": r.choice(list(RunStatus)).value,
               "error": r.choice([None, "", rand_str(r, 20)]), "ttl": r.choice([86400, r.randint(1, 10**6)])}
        out.append(case(AREA, "update-status", i, "derive", "json-ordered", inp, do_update_status(inp)))
    return out


def gen_list_active(r):
    out = []
    for i in range(N // 2):
        stored = {}
        for _ in range(r.randint(0, 6)):
            s = rand_state(r, r.choice(["run", "run", "job"]))
            s["status"] = r.choice([RunStatus.RUNNING.value, s["status"]])
            stored[f"{RunStateManager.KEY_PREFIX}:{s['run_id']}"] = json.dumps(s)
        inp = {"stored": stored}
        out.append(case(AREA, "list-active", i, "derive", "json", inp, do_list_active(inp),
                        "run ids (sorted) of the RUNNING states found by KEYS orchestrator:run_state:run_*"))
    return out


def main() -> None:
    run({"save": gen_save, "update-status": gen_update_status, "list-active": gen_list_active}, OUT, AREA)


if __name__ == "__main__":
    main()
