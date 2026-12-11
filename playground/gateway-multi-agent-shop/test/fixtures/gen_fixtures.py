"""Generate the golden fixtures for the TS port from the real Python gateway-multi-agent-shop.

- mcp: the FastMCP server's tools/list and the results of deterministic tool calls.
- web: GET / in the three System One states, and the JSON of /status and /chat responses.
- public/index.html: web.py's HTML_PAGE verbatim, with the rendered MODE_DESCRIPTIONS replaced by
  the __MODE_DESCRIPTIONS__ placeholder (the TS app renders it from config, as web.py does).

Run from the repo root (never writes into reference/):
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/gateway-multi-agent-shop/test/fixtures/gen_fixtures.py
"""

import asyncio
import importlib
import json
import sys
from pathlib import Path

from mcp.shared.memory import create_connected_server_and_client_session

APP = Path("reference/continuum-python/playground/gateway-multi-agent-shop").resolve()
OUT = Path(__file__).parent
sys.path.insert(0, str(APP))

JEV = "openrouter:typesafe/jev-1.13"

# Run in order on one server. checkout's order id uses Python's salted hash(), so the TS test
# checks it by shape.
CALLS = [
    ("search_products", {}),
    ("search_products", {"query": "dog"}),
    ("search_products", {"query": "TOYS", "animal": "Dog"}),
    ("search_products", {"animal": "cat", "category": "Food"}),
    ("get_product", {"product_id": "p3"}),
    ("get_product", {"product_id": "nope"}),
    ("view_cart", {"session_id": "s1"}),
    ("checkout", {"session_id": "s1"}),
    ("add_to_cart", {"session_id": "s1", "product_id": "p5"}),
    ("add_to_cart", {"session_id": "s1", "product_id": "p5", "quantity": 2}),
    ("add_to_cart", {"session_id": "s1", "product_id": "p1"}),
    ("add_to_cart", {"session_id": "s1", "product_id": "zz"}),
    ("view_cart", {"session_id": "s1"}),
    ("fetch_inventory", {}),
    ("fetch_inventory", {"animal": "CAT"}),
    ("read", {}),
    ("read", {"path": "other.yaml"}),
    ("write", {"path": "other.yaml", "content": "pool: 50"}),
    ("read", {"path": "other.yaml"}),
    ("fetch_order_logs", {"limit": 0}),
    ("fetch_order_logs", {"limit": 37}),
]


def dump(model) -> dict:
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)


async def describe_mcp() -> dict:
    server = importlib.import_module("server")
    async with create_connected_server_and_client_session(server.mcp._mcp_server) as client:
        tools = await client.list_tools()
        out = {"server_name": server.mcp.name, "tools": [dump(t) for t in tools.tools], "calls": []}
        for name, args in CALLS:
            result = await client.call_tool(name, args)
            out["calls"].append({"tool": name, "args": args, "result": dump(result)})
        checkout = await client.call_tool("checkout", {"session_id": "s1"})
        out["checkout"] = dump(checkout)
    return out


def describe_web() -> dict:
    from unittest.mock import patch

    from fastapi.testclient import TestClient

    from continuum.config import settings
    from continuum.core.container import reset_container
    from continuum.system_one.registry import clear_classifier_cache

    web = importlib.import_module("web")
    client = TestClient(web.app)

    def state(backend, key):
        settings.system_one_backend = backend
        settings.openrouter_api_key = key
        settings.system_one_disabled = False
        reset_container()
        clear_classifier_cache()

    out: dict = {"index": {}, "status": {}, "chat": {}}
    for label, backend, key in (
        ("unset", None, None),
        ("ready", JEV, "test-key"),
        ("no_key", JEV, None),
    ):
        state(backend, key)
        page = client.get("/")
        out["index"][label] = {
            "status": page.status_code,
            "content_type": page.headers["content-type"],
            "body": page.text,
        }
        res = client.get("/status")
        out["status"][label] = {"status": res.status_code, "json": res.json()}

    state(None, None)

    def post(body):
        res = client.post("/chat", json=body)
        return {"status": res.status_code, "json": res.json()}

    base = {"message": "hi", "user_id": "u", "conversation_id": "c"}
    out["chat"]["unknown_mode"] = post({**base, "mode": "nope"})
    out["chat"]["system_one_unavailable"] = post({**base, "mode": "router-system-one"})
    out["chat"]["missing_field"] = post({"message": "hi", "user_id": "u"})

    class Stub:
        _initialized = True

        async def initialize(self):
            pass

        async def chat(self, message, user_id, conversation_id):
            return f"echo {message} {user_id} {conversation_id}"

    with patch.object(web, "create_workflow", return_value=Stub()):
        out["chat"]["default_mode"] = post(base)
    web._workflows.clear()

    class Boom(Exception):
        def __str__(self):
            return ""

    class Failing:
        async def initialize(self):
            raise Boom()

    with patch.object(web, "create_workflow", return_value=Failing()):
        out["chat"]["init_failure"] = post({**base, "mode": "router"})
    out["status"]["after_failure"] = {"json": client.get("/status").json()}
    web._init_errors.clear()
    return out


def extract_page() -> None:
    web = importlib.import_module("web")
    rendered = str(dict(web.MODE_DESCRIPTIONS)).replace("'", '"')
    assert web.HTML_PAGE.count(rendered) == 1
    page = web.HTML_PAGE.replace(rendered, "__MODE_DESCRIPTIONS__")
    (OUT.parent.parent / "public" / "index.html").write_text(page)


def main() -> None:
    extract_page()
    mcp = asyncio.run(describe_mcp())
    web = describe_web()
    for name, data in (("mcp-server.json", mcp), ("web.json", web)):
        (OUT / name).write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
