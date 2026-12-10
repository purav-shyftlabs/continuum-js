"""Phase 3 gate harness (spec 08 sections 3.5 and 4.3 item 3; spec 01 section 3.7).

One agent with in-process function tools (MCPServerFunction), long-term memory (a keyword memory
provider behind the real MemoryClient) and sessions (the real SessionClient) runs through the REAL
Python ``AgentRunner``. The LLM is the real ``OpenAIProvider`` behind ``LLMClient``; its HTTP traffic
goes to a scripted local stub (no API key here), so every cassette is marked synthetic.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \\
      .cache/py/bin/python conformance/e2e/agent_e2e.py record|verify
    E2E_PREFIX=<key prefix> ... agent_e2e.py turn <scenario> <turn> <session_id|->   # one turn on Redis

``record`` writes ``conformance/cassettes/agent/<scenario>.json`` per scenario: the scenario (``call``),
one cassette interaction per LLM request, and Python's result (``expected``: the serialized event
sequence of ``run_stream`` or the ``run()`` response, plus the final session and memory state).
``verify`` replays every cassette through Python again. ``turn`` replays one turn of a two-turn
session scenario against Redis (REDIS_HOST/REDIS_PORT) so the TS suite can continue a session in
Python (conformance/runners/ts/agent-e2e-session.test.ts).
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
import os
import random
import re
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest import mock

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "conformance" / "cassettes" / "python"), str(Path(__file__).parent)]
sys.path.insert(0, os.environ.get("CONTINUUM_PY_SRC", str(ROOT / "reference" / "continuum-python" / "src")))
KEY = "cassette-placeholder-key"
if __name__ == "__main__":
    # Before continuum.config loads: a placeholder key (the stub/cassette answers), no Langfuse, no mem0.
    os.environ.update(OPENAI_API_KEY=KEY, LANGFUSE_ENABLED="false", MEMORY_ENABLED="false")
    os.environ.setdefault("LOG_LEVEL", "ERROR")

from _cassettes import Cassette, _http_modules, use_cassette  # noqa: E402
from agent_e2e_fakes import KeywordMemory, scripted_reply  # noqa: E402

DIR = ROOT / "conformance" / "cassettes"
SEED = 20261210
SYNTHETIC = {"synthetic": True, "note": "synthetic, re-record in nightly"}
KINDS = ["plain", "tool", "multi_tool", "tool_error", "handoff", "run_error", "max_turns"]
MAX_TURNS = 3
PER_KIND = 3
SESSIONS = 3  # two-turn session scenarios for the cross-language continuation
MODEL = "gpt-4o-mini"
WORDS = ["alpha", "beta", "gamma", "café", "naïve", "日本", "🙂", "42", "hello", "x", 'q"uote', "back\\slash"]
CITIES = ["Paris", "Tokyo", "Lima", "Oslo"]
FACTS = ["likes green tea", "lives in Oslo", "has a cat named Miso", "works on alpha project"]


def _text(r: random.Random, lo: int = 1, hi: int = 8) -> str:
    return " ".join(r.choice(WORDS) for _ in range(r.randint(lo, hi)))


def _tool_call(r: random.Random) -> dict[str, Any]:
    pick = r.choice(["add", "weather", "weather", "add"])
    if pick == "add":
        return {"name": "kit__add", "args": {"a": r.randint(-50, 500), "b": r.randint(-50, 500)}}
    return {"name": "kit__weather", "args": {"city": r.choice(CITIES)}}


def scenario(kind: str, i: int, mode: str) -> dict[str, Any]:
    """One generated scenario: the agent setup, the input and the scripted LLM turns."""
    r = random.Random(f"{SEED}:agent:{kind}:{mode}:{i}")
    turns: list[dict[str, Any]] = []
    child: list[dict[str, Any]] = []
    if kind == "plain":
        turns = [{"text": _text(r)}]
    elif kind == "tool":
        turns = [{"tool_calls": [_tool_call(r)]}, {"text": _text(r)}]
    elif kind == "multi_tool":
        turns = [{"tool_calls": [_tool_call(r) for _ in range(r.randint(2, 3))]}]
        if r.random() < 0.5:
            turns.append({"tool_calls": [_tool_call(r)]})
        turns.append({"text": _text(r)})
    elif kind == "tool_error":
        bad = r.choice([
            {"name": "kit__explode", "args": {"reason": _text(r, 1, 3)}},
            {"name": "kit__missing", "args": {}},
            {"name": "kit__add", "args": {"a": "not-a-number", "b": 1}},
        ])
        turns = [{"tool_calls": [bad]}, {"text": _text(r)}]
    elif kind == "handoff":
        turns = [{"tool_calls": [{"name": "handoff_to_specialist", "args": {"reason": _text(r, 1, 4)}}]}, {"text": _text(r)}]
        child = [{"text": _text(r)}]
    elif kind == "run_error":
        turns = [{"error": r.choice([400, 401, 404, 422])}]
    elif kind == "max_turns":
        turns = [{"tool_calls": [_tool_call(r)]} for _ in range(MAX_TURNS + 1)]
    return {
        "name": f"{mode}-{kind}-{i:02d}",
        "kind": kind,
        "mode": mode,
        "input": _text(r, 2, 6) + " " + r.choice(["weather in Oslo?", "sum?", "green tea?", "my cat?", "alpha project?"]),
        "user_id": f"user-{r.randint(1, 999)}",
        "memories": r.sample(FACTS, r.randint(0, 3)),
        "instructions": r.choice(["Be brief.", "You are a helpful assistant.", "Answer in one line. Use tools."]),
        "turns": turns,
        "child_turns": child,
    }


def session_scenario(i: int) -> dict[str, Any]:
    """A two-turn session: turn 2's request must carry turn 1's history."""
    r = random.Random(f"{SEED}:agent:session:{i}")
    base = scenario(r.choice(["plain", "tool"]), 100 + i, "run")
    second = scenario(r.choice(["plain", "tool"]), 200 + i, "run")
    return {**base, "name": f"session-{i:02d}", "kind": "session", "turn_inputs": [base["input"], second["input"]],
            "turn_scripts": [base["turns"], second["turns"]]}


# --- the runtime -------------------------------------------------------------------------------------


def _tools_server() -> Any:
    from continuum.tools.mcp import FunctionTool, MCPServerFunction

    def explode(args: dict[str, Any]) -> Any:
        raise ValueError(f"exploded: {args.get('reason', '')}")

    num = {"type": "integer"}
    return MCPServerFunction("kit", [
        FunctionTool(name="add", description="Add two integers.", fn=lambda a: a["a"] + a["b"],
                     input_schema={"type": "object", "properties": {"a": num, "b": num}, "required": ["a", "b"]}),
        FunctionTool(name="weather", description="Weather for a city.",
                     fn=lambda a: {"city": a["city"], "temp_c": len(a["city"]) * 3, "sky": "clear"},
                     input_schema={"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}),
        FunctionTool(name="explode", description="Always fails.", fn=explode,
                     input_schema={"type": "object", "properties": {"reason": {"type": "string"}}}),
    ])


async def build(spec: dict[str, Any], session_provider: Any | None = None) -> tuple[Any, Any, Any, Any]:
    """(runner, agent, session_client, memory) for a scenario; sessions in memory unless a provider is given."""
    from continuum.agent.base import BaseAgent
    from continuum.agent.config import AgentConfig, AgentMemoryConfig
    from continuum.agent.runner import AgentRunner
    from continuum.agent.types import Handoff
    from continuum.llm.client import LLMClient
    from continuum.memory.client import MemoryClient
    from continuum.memory.config import MemoryConfig
    from continuum.session.client import SessionClient
    from continuum.session.config import SessionConfig
    from continuum.session.providers.memory import MemorySessionProvider
    from continuum.tools.executor import ToolExecutor
    from continuum.tools.util import MCPUtil

    server = _tools_server()
    tool_defs = await MCPUtil.get_function_tools(server)
    executor = ToolExecutor(tool_registry={server: None})
    await executor.initialize()
    memory = KeywordMemory(spec["user_id"], spec["memories"])
    memory_client = MemoryClient(config=MemoryConfig(enabled=True), provider=memory)
    session_config = SessionConfig(enabled=True, memory_write_mode="sync")
    provider = session_provider or MemorySessionProvider(session_config)
    sessions = SessionClient(session_config=session_config, memory_client=memory_client, provider=provider)
    memory_config = AgentMemoryConfig(search_memories=True, store_memories=True)
    config = AgentConfig(log_to_session=True, max_turns=MAX_TURNS)
    handoffs = [Handoff(target_agent="specialist", description="Hand off hard questions")] if spec["kind"] == "handoff" else []
    agent = BaseAgent(name="e2e-agent", instructions=spec["instructions"], model=MODEL, tools=tool_defs,
                      tool_executor=executor, handoffs=handoffs, memory_config=memory_config, config=config)
    specialist = BaseAgent(name="specialist", instructions="You are the specialist.", model=MODEL,
                           memory_config=AgentMemoryConfig(search_memories=False, store_memories=False),
                           config=AgentConfig(log_to_session=False))
    runner = AgentRunner(llm_client=LLMClient(enable_langfuse=False), memory_client=memory_client,
                         session_client=sessions, tool_executor=executor, agent_registry={"specialist": specialist})
    return runner, agent, sessions, memory


VOLATILE = {"run_id": "<id>", "timestamp": "<ts>", "trace_id": "<id>", "span_id": "<id>"}
VOLATILE_DATA = {"handoff_id": "<id>", "latency_ms": "<ms>", "duration_ms": "<ms>", "step_id": "<id>"}


_IDS = re.compile(r"run_[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


# Spec 03 section 4 item 15 (accepted deviation): the provider SDK's own str(e) differs, Python
# "Error code: 401 - <msg>" from class AuthenticationError, JS "401 <msg>" from class Error.
_SDK_CODE = re.compile(r"Error code: (\d{3}) - ")
_SDK_CAUSE = re.compile(r"Caused by: [A-Za-z]*Error: (\d{3}) ")


def normalize_text(s: str) -> str:
    """Generated run and trace ids, and the SDK error text, inside an error message."""
    return _SDK_CAUSE.sub(r"Caused by: <sdk-error>: \1 ", _SDK_CODE.sub(r"\1 ", _IDS.sub("<id>", s)))


def normalize_event(ev: dict[str, Any]) -> dict[str, Any]:
    out = {k: (VOLATILE[k] if k in VOLATILE and v is not None else v) for k, v in ev.items()}
    data = out.get("data")
    if isinstance(data, dict):
        out["data"] = {k: (VOLATILE_DATA[k] if k in VOLATILE_DATA and v is not None else v) for k, v in data.items()}
        if isinstance(out["data"].get("error"), str):
            out["data"]["error"] = normalize_text(out["data"]["error"])
    return out


async def state(sessions: Any, session_id: str, memory: KeywordMemory) -> dict[str, Any]:
    history = await sessions.get_conversation_history(session_id)
    return {"session": [m.to_dict() for m in history], "memory": memory.dump()}


async def run_turn(spec: dict[str, Any], text: str, session_id: str | None, built: tuple[Any, ...]) -> dict[str, Any]:
    """Run one turn (stream or run mode) and return Python's observable result."""
    from continuum.agent.exceptions import AgentError

    runner, agent, sessions, memory = built
    if session_id is None:
        session_id = await sessions.get_or_create_session(user_id=spec["user_id"])
    kw = {"session_id": session_id, "user_id": spec["user_id"]}
    out: dict[str, Any] = {}
    if spec["mode"] == "stream":
        events: list[dict[str, Any]] = []
        try:
            async for ev in runner.run_stream(agent, text, **kw):
                events.append(normalize_event(ev.to_dict()))
        except AgentError as e:
            out["raised"] = {"type": type(e).__name__, "message": normalize_text(str(e))}
        out["events"] = json.dumps(events)
    else:
        try:
            res = await runner.run(agent, text, **kw)
            out["response"] = {"content": res.content, "status": res.status.value, "error": res.error,
                               "turn_count": res.turn_count, "agent_name": res.agent_name}
        except AgentError as e:
            out["raised"] = {"type": type(e).__name__, "message": normalize_text(str(e))}
    return {**out, **(await state(sessions, session_id, memory))}


@contextlib.contextmanager
def scripted_stub(turns: list[dict[str, Any]], child_turns: list[dict[str, Any]]) -> Iterator[None]:
    """Route the 'real' transports to the scripted stub (the record wrapper sits on top)."""
    queues: dict[str, Any] = {"main": list(turns), "child": list(child_turns)}

    def patches(mod: Any) -> list[Any]:
        async def handle_async(_t: Any, request: Any) -> Any:
            await request.aread()
            status, headers, content = scripted_reply(request, queues)
            return mod.Response(status, headers=headers, content=content, request=request)

        return [mock.patch.object(mod.AsyncHTTPTransport, "handle_async_request", handle_async)]

    with contextlib.ExitStack() as stack:
        for mod in _http_modules():
            for p in patches(mod):
                stack.enter_context(p)
        yield


def all_scenarios() -> list[dict[str, Any]]:
    out = [scenario(k, i, m) for m in ("stream", "run") for k in KINDS for i in range(PER_KIND)]
    return out + [session_scenario(i) for i in range(SESSIONS)]


async def record(spec: dict[str, Any]) -> None:
    meta = {"version": "2.1.0", **SYNTHETIC}
    if spec["kind"] == "session":
        built = await build(spec)
        sid = await built[2].get_or_create_session(user_id=spec["user_id"])
        expected = []
        for t, (text, turns) in enumerate(zip(spec["turn_inputs"], spec["turn_scripts"])):
            name = f"agent/{spec['name']}-turn{t + 1}"
            with scripted_stub(turns, []), use_cassette(name, mode="record", directory=DIR, recorded_with=meta) as cas:
                expected.append(await run_turn(spec, text, sid, built))
            _finish(cas, {**spec, "turn": t + 1}, expected[-1])
        return
    with scripted_stub(spec["turns"], spec["child_turns"]), use_cassette(
        f"agent/{spec['name']}", mode="record", directory=DIR, recorded_with=meta
    ) as cas:
        result = await run_turn(spec, spec["input"], None, await build(spec))
    _finish(cas, spec, result)


def _finish(cas: Cassette | None, spec: dict[str, Any], expected: dict[str, Any]) -> None:
    assert cas is not None
    for it in cas.data["interactions"]:
        it["match"] = {"on": ["method", "url", "body"]}  # strict: the whole canonical body must match
    cas.data["call"] = {**spec, "expected": expected}
    cas.save()


def _strip(result: dict[str, Any]) -> dict[str, Any]:
    """Session timestamps are wall-clock; compare everything else."""
    out = copy.deepcopy(result)
    for m in out.get("session", []):
        m.pop("timestamp", None)
    return out


async def verify(spec: dict[str, Any]) -> None:
    if spec["kind"] == "session":
        built = await build(spec)
        sid = await built[2].get_or_create_session(user_id=spec["user_id"])
        for t, text in enumerate(spec["turn_inputs"]):
            name = f"agent/{spec['name']}-turn{t + 1}"
            expected = Cassette(DIR / f"{name}.json", "replay").data["call"]["expected"]
            with use_cassette(name, mode="replay", directory=DIR) as cas:
                got = await run_turn(spec, text, sid, built)
            assert _strip(got) == _strip(expected), f"{name}: replay result differs"
            assert cas is not None and cas.unused() == 0, f"{name}: unused interactions"
        return
    name = f"agent/{spec['name']}"
    expected = Cassette(DIR / f"{name}.json", "replay").data["call"]["expected"]
    with use_cassette(name, mode="replay", directory=DIR) as cas:
        got = await run_turn(spec, spec["input"], None, await build(spec))
    assert _strip(got) == _strip(expected), f"{name}: replay result differs"
    assert cas is not None and cas.unused() == 0, f"{name}: unused interactions"


async def turn_on_redis(name: str, turn: int, session_id: str) -> dict[str, Any]:
    """Replay one turn of a session scenario against Redis (for the cross-language continuation)."""
    from continuum.session.config import SessionConfig
    from continuum.session.providers.redis import RedisSessionProvider

    cname = f"agent/{name}-turn{turn}"
    spec = Cassette(DIR / f"{cname}.json", "replay").data["call"]
    config = SessionConfig(enabled=True, memory_write_mode="sync", redis_host=os.environ.get("REDIS_HOST", "localhost"),
                           redis_port=int(os.environ.get("REDIS_PORT", "6379")), key_prefix=os.environ["E2E_PREFIX"])
    built = await build(spec, RedisSessionProvider(config))
    sid = session_id if session_id != "-" else await built[2].get_or_create_session(user_id=spec["user_id"])
    with use_cassette(cname, mode="replay", directory=DIR) as cas:
        got = await run_turn(spec, spec["turn_inputs"][turn - 1], sid, built)
    assert cas is not None and cas.unused() == 0, f"{cname}: unused interactions"
    return {**got, "session_id": sid}


async def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "verify"
    if cmd == "turn":
        print(json.dumps(await turn_on_redis(sys.argv[2], int(sys.argv[3]), sys.argv[4])))
        return
    specs = all_scenarios()
    for spec in specs:
        await (record(spec) if cmd == "record" else verify(spec))
    print(f"{len(specs)} agent scenarios {'recorded (synthetic)' if cmd == 'record' else 'verified (replay)'}")


if __name__ == "__main__":
    asyncio.run(main())
