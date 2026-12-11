"""Generate the golden fixtures for the incident desk from the real Python app.

Writes test/fixtures/python.json (MCP tool listing, deterministic tool results, data constants,
web route key sets) and public/index.html (HTML_PAGE from web.py, verbatim). Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/headroom-compression-incident-desk/test/fixtures/gen_fixtures.py
"""

import ast
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

APP = Path("reference/continuum-python/playground/headroom-compression-incident-desk").resolve()
HERE = Path(__file__).parent
sys.path.insert(0, str(APP))

import data  # noqa: E402
import server  # noqa: E402
from mcp.shared.memory import create_connected_server_and_client_session  # noqa: E402

# Calls whose results do not depend on the seeded PRNG (TS uses mulberry32, not Mersenne Twister).
CALLS = [
    ("fetch_logs", {"service": "billing"}),
    ("query_orders_db", {"status": "shipped"}),
    ("read", {"path": "service.yaml"}),
    ("read", {"path": "./service.yaml"}),
    ("read", {"path": "secrets.env"}),
    ("write", {"path": "other.yaml", "content": "x"}),
    ("write", {"path": "service.yaml", "content": "hello"}),
    ("write", {"path": "service.yaml", "content": "pool_max_size: 50"}),
    ("read", {"path": "service.yaml"}),
    ("write", {"path": "service.yaml", "content": "service:\n  name: x\ndatabase:\n  port: 1\n"}),
    ("read", {}),
    ("fetch_postmortem", {"incident_id": "INC-1"}),
]


def dump(model) -> dict:
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)


async def mcp_listing() -> dict:
    async with create_connected_server_and_client_session(server.mcp._mcp_server) as client:
        tools = await client.list_tools()
        calls = []
        for tool, args in CALLS:
            res = await client.call_tool(tool, args)
            calls.append({"tool": tool, "args": args, "result": dump(res)})
        return {"server_name": server.mcp.name, "tools": [dump(t) for t in tools.tools], "calls": calls}


def html_page() -> str:
    """Evaluate SCENARIOS, _SCENARIO_BTNS and HTML_PAGE from web.py without importing it."""
    tree = ast.parse((APP / "web.py").read_text(encoding="utf-8"))
    wanted = {"SCENARIOS", "_SCENARIO_BTNS", "HTML_PAGE"}
    ns: dict = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in wanted for t in node.targets
        ):
            exec(compile(ast.Module([node], []), "web.py", "exec"), ns)
    return ns["HTML_PAGE"], ns["SCENARIOS"]


def web_key_sets() -> dict:
    """Key sets of every web route, from the real FastAPI app (agent not connected, sidecar
    stubbed), plus the glassbox and chat payloads built by the real IncidentAgent helpers."""
    import agent as agent_mod
    import config as rig_config
    import web
    from fastapi.testclient import TestClient

    from continuum.config import settings

    out: dict = {}
    client = TestClient(web.app)  # no `with`: lifespan does not run, so _agent stays None

    class _Resp:
        def __init__(self, body):
            self._body = body

        def json(self):
            return self._body

    health = {"version": "0.29.0", "config": {"disable_kompress": False}}
    with patch("httpx.get", return_value=_Resp(health)):
        out["sidecar_up"] = sorted(client.get("/sidecar").json())
    with patch("httpx.get", side_effect=OSError("down")):
        out["sidecar_down"] = sorted(client.get("/sidecar").json())
        out["sidecar_stats_down"] = rig_config.sidecar_stats()
    out["not_ready"] = {
        "sidecar_toggle": client.post("/sidecar-toggle", json={"dead": True}).json(),
        "forge": client.post("/forge", json={}).json(),
        "chat": sorted(client.post("/chat", json={"message": "hi"}).json()),
        "chat_rag": sorted(client.post("/chat-rag").json()),
        "chat_stream": [json.loads(x) for x in client.post("/chat-stream", json={"message": "hi"}).text.splitlines()],
    }
    out["validation_status"] = {
        "chat_missing_message": client.post("/chat", json={}).status_code,
        "toggle_missing_dead": client.post("/sidecar-toggle", json={}).status_code,
    }
    settings.headroom_enabled = False
    out["messages_dump_disabled"] = client.get("/messages-dump").json()
    out["glassbox_disabled"] = agent_mod.IncidentAgent._headroom_glassbox(set())

    stats = SimpleNamespace(tokens_before=1000, tokens_after=250, compression_ratio=0.25,
                            transforms_applied=["router:log:0.25"])
    msgs = [{"role": "system", "content": "s"},
            {"role": "assistant", "content": None, "tool_calls": [{"id": "c1"}]},
            {"role": "tool", "tool_call_id": "c1", "content": "x" * 10}]
    comp = SimpleNamespace(last_stats=stats, issued_hashes={"a" * 24, "b" * 24},
                           run_totals={"calls": 2, "tokens_removed": 750},
                           last_messages_before=msgs, last_messages_after=msgs)
    settings.headroom_enabled = True
    with patch.object(agent_mod, "get_headroom_compressor", return_value=comp):
        out["glassbox"] = agent_mod.IncidentAgent._headroom_glassbox({"a" * 24})
    comp.last_stats = None
    with patch.object(agent_mod, "get_headroom_compressor", return_value=comp):
        out["glassbox_no_stats"] = agent_mod.IncidentAgent._headroom_glassbox(set())
    with patch("continuum.llm.headroom.compressor.get_headroom_compressor", return_value=comp):
        comp.last_stats = stats
        out["messages_dump"] = client.get("/messages-dump").json()
    settings.headroom_enabled = False
    return out


def main() -> None:
    page, scenarios = html_page()
    (HERE.parent.parent / "public" / "index.html").write_text(page, encoding="utf-8")
    listing = asyncio.run(mcp_listing())
    fixture = {
        "mcp": listing,
        "data": {
            "SERVICE_YAML": data.SERVICE_YAML,
            "INCIDENT_TOKENS": data.INCIDENT_TOKENS,
            "POSTMORTEM_IMPACT_FACT": data.POSTMORTEM_IMPACT_FACT,
            "ANSWER_RUNBOOK_ID": data.ANSWER_RUNBOOK_ID,
            "GROUND_TRUTH": data.GROUND_TRUTH,
            "orders_keys": list(data.generate_failed_orders()[0]),
            "runbook_keys": list(data.generate_runbook_results("q")[0]),
            "logs_line_count": len(data.generate_logs().splitlines()),
            "orders_count": len(data.generate_failed_orders()),
            "runbook_lines": len(data.format_runbook_results("q").splitlines()),
            "runbook_header": data.format_runbook_results("pool's").splitlines()[0],
            # golden vectors for _ts: the log offsets plus seeded uniform offsets (order rows)
            "ts_vectors": [
                [x, data._ts(x)]
                for x in [i * 0.5 for i in range(0, 900, 7)]
                + [__import__("random").Random(7).uniform(0, 2100) for _ in range(200)]
            ],
            "wrap_vectors": [
                [p, __import__("textwrap").fill(p, width=90)]
                for p in [" ".join(data._PM_SENTENCES[i : i + k]) for i in range(10) for k in (1, 3, 5)]
            ],
        },
        "scenarios": scenarios,
        "web": web_key_sets(),
    }
    (HERE / "python.json").write_text(json.dumps(fixture, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("wrote python.json and public/index.html", file=sys.stderr)


main()
