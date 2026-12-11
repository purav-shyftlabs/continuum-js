"""Generate the golden MCP listings and tool results from the real Python FastMCP shop servers.

Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/gateway-local-shop/test/fixtures/gen_fixtures.py
"""

import asyncio
import contextlib
import importlib.util
import io
import json
import random
import sys
import tempfile
from pathlib import Path

from mcp.shared.memory import create_connected_server_and_client_session

APP = Path("reference/continuum-python/playground/gateway-local-shop")
OUT = Path(__file__).parent / "mcp-servers.json"
TIMING_OUT = Path(__file__).parent / "timing-report.json"
WEB_OUT = Path(__file__).parent / "web-routes.json"

# Scripted runner event streams (type name, data) replayed by both languages' chat_stream.
STREAMS = {
    "tools": [
        ("CONTENT_DELTA", {"content": "Looking"}),
        ("CONTENT_DELTA", {"content": ""}),
        ("TOOL_CALL_START", {"tool_name": "shop__search_products"}),
        ("TOOL_CALL_END", {"tool_name": "shop__search_products", "result": "[]"}),
        ("CONTENT_DELTA", {"content": " Found 3 dog toys \u2014 \u00fcn\u00efcode \"q\""}),
        ("RUN_END", {"content": "x", "turn_count": 2}),
        ("CONTENT_DELTA", {"content": "after the end"}),
    ],
    "run_error": [("RUN_ERROR", {"error": "boom", "error_type": "RuntimeError"})],
    "no_error_text": [("RUN_ERROR", {})],
    "raises": "kaput",
}
ENTRIES = [
    ("id-1", "likes dogs", {"_data_labels": ["external"], "_user_id": "u1"}),
    ("id-2", "name is Tom", None),
    ("id-3", "Jack is a student", {"_reviewed": {"by": "tom", "at": "2026-09-02T10:00:00", "cleared": ["external"]}}),
    ("id-4", "odd", "not a dict"),
]
REQUESTS = [
    ("GET", "/status", None),
    ("POST", "/chat", {"message": "hi", "user_id": "u1", "conversation_id": "c1"}),
    ("POST", "/chat", {"message": "hi", "user_id": "bad id!", "conversation_id": "c1"}),
    ("POST", "/chat", {"message": "hi"}),
    ("POST", "/chat/stream", {"message": "hi", "user_id": "u1", "conversation_id": "c1"}),
    ("POST", "/chat/stream", {"message": "hi", "user_id": "bad id!", "conversation_id": "c1"}),
    ("GET", "/memory/list?user_id=u1", None),
    ("GET", "/memory/list", None),
    ("POST", "/memory/delete", {"memory_id": "id-1"}),
    ("POST", "/memory/approve", {"memory_id": "id-1", "user_id": "tom"}),
    ("POST", "/memory/clear", {"user_id": "u1"}),
]

# Calls with deterministic results (checkout's order id uses Python's salted hash(), so it is
# checked by shape only). Each step runs in order on one server.
CALLS = [
    ("search_products", {"query": "dog"}),
    ("search_products", {"query": "", "animal": "cat"}),
    ("search_products", {"query": "toys", "category": "TOYS"}),
    ("search_products", {"query": "zzz"}),
    ("get_product", {"product_id": "p3"}),
    ("get_product", {"product_id": "nope"}),
    ("view_cart", {"session_id": "s1"}),
    ("checkout", {"session_id": "s1"}),
    ("add_to_cart", {"session_id": "s1", "product_id": "p5"}),
    ("add_to_cart", {"session_id": "s1", "product_id": "p5", "quantity": 2}),
    ("add_to_cart", {"session_id": "s1", "product_id": "p1"}),
    ("add_to_cart", {"session_id": "s1", "product_id": "zz"}),
    ("view_cart", {"session_id": "s1"}),
    ("checkout", {"session_id": "s1"}),
    ("view_cart", {"session_id": "s1"}),
]


def load(name: str):
    spec = importlib.util.spec_from_file_location(f"shop_{name}", APP / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.mcp


def dump(model) -> dict:
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)


async def describe(name: str) -> dict:
    mcp = load(name)
    async with create_connected_server_and_client_session(mcp._mcp_server) as client:
        tools = await client.list_tools()
        resources = await client.list_resources()
        templates = await client.list_resource_templates()
        out = {
            "server_name": mcp.name,
            "tools": [dump(t) for t in tools.tools],
            "resources": [dump(r) for r in resources.resources],
            "resource_templates": [dump(t) for t in templates.resourceTemplates],
            "calls": [],
            "reads": [],
        }
        for tool, args in CALLS:
            res = await client.call_tool(tool, args)
            out["calls"].append({"tool": tool, "args": args, "result": dump(res)})
        for uri in ["shop://catalogue", "shop://categories", "shop://products/p2", "shop://products/x"]:
            if not out["resources"]:
                break
            res = await client.read_resource(uri)
            out["reads"].append({"uri": uri, "result": dump(res)})
        return out


PHASES = [
    "gateway_total_ms", "gateway_pre_upstream_ms", "upstream_ms", "classifier_ms",
    "classifier_llm_call_ms", "classifier_extract_ms", "provider_attempt_1_ms",
    "provider_attempt_2_ms", "request_shaping_1_ms", "auth_ms", "cache_lookup_ms",
]


def random_log(rng: random.Random) -> list[str]:
    """Probe-shaped JSONL: turns, untagged calls, skipped classifications, junk lines."""
    turns = [f"t{rng.randrange(16**6):06x}" for _ in range(rng.randint(1, 4))]
    lines = []
    for _ in range(rng.randint(1, 14)):
        if rng.random() < 0.05:
            lines.append(rng.choice(["", "not json", "   "]))
            continue
        rec = {"ts": "2026-12-01T00:00:00", "seq": rng.randint(1, 9)}
        if rng.random() < 0.85:
            rec["turn_id"] = rng.choice(turns)
        rec["client_ms"] = rng.choice([round(rng.uniform(0, 6000), rng.randint(0, 3)), rng.randint(0, 900), None])
        timing = {}
        for k in rng.sample(PHASES, rng.randint(0, len(PHASES))):
            timing[k] = rng.choice([round(rng.uniform(0, 3000), rng.randint(0, 3)), rng.randint(0, 50), 0.04, 0.05, 0.25, 2.5])
        if rng.random() < 0.3:
            timing.pop("classifier_ms", None)
            timing["classifier_extract_ms"] = round(rng.uniform(0, 3), 2)
        if timing or rng.random() < 0.5:
            rec["timing"] = timing
        req = {"roles": rng.sample(["system", "user", "assistant", "tool"], rng.randint(0, 4))}
        if rng.random() < 0.3:
            req["declared_complexity"] = rng.choice(["low", "high"])
        if rng.random() < 0.5:
            req["last_user_chars"] = rng.randint(0, 400)
        rec["request"] = req
        if rng.random() < 0.6:
            rec["turn_meta"] = {"question": rng.choice(["show me dog toys", "checkout…", "what's in my cart?"]), "agent_model": "openai/gpt-5-mini", "entrypoint": "chat"}
        lines.append(json.dumps(rec, ensure_ascii=False))
    return lines


def timing_cases() -> list[dict]:
    spec = importlib.util.spec_from_file_location("timing_report", APP / "timing_report.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    rng = random.Random(20261211)
    cases = []
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "timing.jsonl"
        for _ in range(60):
            lines = random_log(rng)
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            out, code = io.StringIO(), 0
            sys.argv = ["timing_report.py", str(path)]
            try:
                with contextlib.redirect_stdout(out):
                    mod.main()
            except SystemExit as e:
                code, out = 1, io.StringIO(str(e.code))
            cases.append({"lines": lines, "exit": code, "output": out.getvalue().replace(str(path), "{path}")})
    return cases


def web_cases() -> dict:
    """Responses of the real FastAPI app over a stubbed agent (no lifespan, no servers, no model)."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    sys.path.insert(0, str(APP))
    import agent as agent_mod
    import web
    from fastapi.testclient import TestClient

    from continuum.agent.types import EventType

    def stub(stream, *, memory_fails=False):
        shop = agent_mod.LocalShopAgent.__new__(agent_mod.LocalShopAgent)
        shop.config = agent_mod.default_config
        shop._initialized, shop._mcp_server, shop._tool_executor = True, None, None
        shop._agent = MagicMock()
        shop._tools = [SimpleNamespace(function=SimpleNamespace(name=f"shop__{n}")) for n in ("search_products", "view_cart")]
        err = RuntimeError("row vanished") if memory_fails else None
        mem = SimpleNamespace(
            is_enabled=True,
            get_all=AsyncMock(return_value=[SimpleNamespace(id=i, memory=t, metadata=m) for i, t, m in ENTRIES], side_effect=err),
            delete=AsyncMock(side_effect=err), mark_reviewed=AsyncMock(side_effect=err), delete_all=AsyncMock(side_effect=err),
        )
        sessions = SimpleNamespace(is_enabled=True, get_or_create_session=AsyncMock(return_value="sess-1"))
        shop._container = SimpleNamespace(session_client=sessions, memory_client=mem)

        async def run_stream(*args, **kwargs):
            if isinstance(stream, str):
                raise RuntimeError(stream)
            for name, data in stream:
                yield SimpleNamespace(type=EventType[name], data=data)

        shop._runner = MagicMock()
        shop._runner._session_service.load_tool_context_state = AsyncMock(return_value=MagicMock())
        shop._runner._session_service.save_tool_context_state = AsyncMock()
        shop._runner.run = AsyncMock(return_value=SimpleNamespace(content="Here you go"))
        shop._runner.run_stream = run_stream
        return shop

    def record(client):
        out = []
        for method, path, body in REQUESTS:
            r = client.request(method, path, json=body)
            ctype = r.headers.get("content-type", "")
            out.append({
                "method": method, "path": path, "body": body, "status": r.status_code,
                "content_type": ctype,
                "headers": {k: r.headers[k] for k in ("cache-control", "x-accel-buffering") if k in r.headers},
                "json": r.json() if ctype.startswith("application/json") else None,
                "text": None if ctype.startswith("application/json") else r.text,
            })
        return out

    client = TestClient(web.app)
    cases = {}
    web._agent, web._init_error = None, None
    cases["not_connected"] = record(client)
    web._init_error = "connection refused"
    cases["init_error"] = record(client)
    web._init_error = None
    for name, stream in STREAMS.items():
        web._agent = stub(stream)
        cases[name] = record(client)
    web._agent = stub(STREAMS["tools"], memory_fails=True)
    cases["memory_fails"] = record(client)
    sys.path.remove(str(APP))
    return {"streams": {k: v for k, v in STREAMS.items()}, "entries": ENTRIES, "cases": cases}


async def main() -> None:
    data = {name: await describe(name) for name in ("server", "server_sse", "server_stdio")}
    OUT.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    TIMING_OUT.write_text(json.dumps(timing_cases(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    WEB_OUT.write_text(json.dumps(web_cases(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {OUT}, {TIMING_OUT} and {WEB_OUT}", file=sys.stderr)


asyncio.run(main())
