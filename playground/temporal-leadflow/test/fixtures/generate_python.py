"""Generate test/fixtures/python.json from the real Python temporal-leadflow app.

Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/temporal-leadflow/test/fixtures/generate_python.py

Records the FakeTwilioMCP tool listing and outputs, the RankedLeadList schema prompt, the web
app's lead parser, and the key sets of every web route for a scripted session (approve, reject,
unauthorized approver) on the Temporal time-skipping test server, with the LLM stubbed through the
container. No API keys or network services are used.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import sys
from pathlib import Path

os.environ.update(
    MEMORY_ENABLED="false", SESSION_ENABLED="false", LANGFUSE_ENABLED="false", OPENAI_API_KEY="x"
)
import dotenv  # noqa: E402

dotenv.load_dotenv = lambda *a, **k: False  # never read a .env

APP = Path(__file__).resolve().parents[4] / "reference/continuum-python/playground/temporal-leadflow"
sys.path.insert(0, str(APP))

import httpx  # noqa: E402
from temporalio.testing import WorkflowEnvironment  # noqa: E402

import web  # noqa: E402
from config import LeadFlowConfig  # noqa: E402
from continuum.core.container import get_container  # noqa: E402
from continuum.llm.structured_output import schema_prompt  # noqa: E402
from continuum.llm.types import LLMResponse  # noqa: E402
from schemas import RankedLeadList  # noqa: E402
from temporal.campaign import build_workflow_input  # noqa: E402
from tools.mock_twilio import FakeTwilioMCP  # noqa: E402

rng = random.Random(20261211)
WORDS = ["Acme", "Bright", "Café", "Dental", "Élan", "Fox", "Green", "Höhe", "Iris", "Joy", "Kite"]


def name() -> str:
    return " ".join(rng.choice(WORDS) for _ in range(rng.randint(1, 3))) + f" {rng.randint(1, 999)}"


async def twilio() -> dict:
    mcp = FakeTwilioMCP()
    await mcp.connect()
    tools = [t.model_dump(mode="json", exclude_none=True) for t in await mcp.list_tools()]
    calls = []
    for _ in range(40):
        n = name()
        for tool, args in (
            ("call_lead", {"name": n, "phone": f"555-{rng.randint(1000, 9999)}", "goal": "demo"}),
            ("leave_voicemail", {"name": n, "phone": "1", "message": f"Hi {n}"}),
            ("check_availability", {"name": n}),
        ):
            calls.append({"tool": tool, "args": args})
    calls += [
        {"tool": t, "args": None} for t in ("call_lead", "leave_voicemail", "check_availability")
    ]
    calls.append({"tool": "nope", "args": {}})
    for c in calls:
        r = await mcp.call_tool(c["tool"], c["args"])
        c["result"] = r.model_dump(mode="json", exclude_none=True)
    return {"tools": tools, "calls": calls}


def lead_texts() -> list:
    out = ["", "not json", "```json\n{\"niche\": 3}\n```"]
    for i in range(30):
        leads = [
            {
                "rank": j + 1,
                "name": name(),
                "score": rng.choice([rng.randint(1, 10), round(rng.uniform(0.5, 10.4), 1), 2.5, 3.5]),
                "sources": ["web-agent"],
                **({"phone": None} if rng.random() < 0.3 else {}),
            }
            for j in range(rng.randint(0, 4))
        ]
        body = {"niche": "dentists", "location": name(), "leads": leads}
        if rng.random() < 0.4:
            body["total"] = rng.randint(0, 9)
        text = json.dumps(body, ensure_ascii=rng.random() < 0.5)
        if i % 3 == 0:
            text = f"```json\n{text}\n```"
        elif i % 3 == 1:
            text = f"```\n{text}```"
        out.append(text)
    return [{"text": t, "parsed": web._try_parse_leads(t)} for t in out]


SCORED = json.dumps(
    {
        "niche": "dentists",
        "location": "Austin",
        "total": 0,
        "leads": [{"rank": 1, "name": "Bright Smile", "score": 7.6, "sources": ["web-agent"]}],
    }
)


class FakeLLM:
    """Answers by the agent's system prompt: scrapers list leads, scoring returns JSON."""

    is_enabled = True

    async def chat(self, messages, **kwargs) -> LLMResponse:
        first = messages[0]
        system = first.get("content") if isinstance(first, dict) else first.content
        content = SCORED if system.startswith("You are a lead scoring") else "[LEADS] ok"
        return LLMResponse(model="gpt-4o-mini", content=content)


def shape(value):
    """Key structure of a JSON value: dicts become sorted key lists (recursing), lists their first item."""
    if isinstance(value, dict):
        return {k: shape(v) for k, v in sorted(value.items())}
    if isinstance(value, list):
        return [shape(value[0])] if value else []
    return type(value).__name__


async def routes() -> list:
    env = await WorkflowEnvironment.start_time_skipping()
    get_container().set_llm_client(FakeLLM())
    web._app_config = LeadFlowConfig(temporal_host=env.client.service_client.config.target_host)
    log = []
    try:
        async with web.app.router.lifespan_context(web.app):
            transport = httpx.ASGITransport(app=web.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:

                async def call(step, method, path, body=None):
                    r = await c.request(method, path, json=body)
                    log.append({"step": step, "method": method, "path": path.split("/")[1],
                                "status": r.status_code, "shape": shape(r.json())})
                    return r.json()

                async def wait(cid, want):
                    for _ in range(600):
                        r = (await c.get(f"/campaign/{cid}/status")).json()
                        if r.get("status") in want:
                            return
                        await asyncio.sleep(0.1)
                    raise TimeoutError(want)

                await call("health", "GET", "/health")
                await call("campaigns_empty", "GET", "/campaigns")
                await call("status_unknown", "GET", "/campaign/lf-missing/status")
                await call("start_invalid", "POST", "/campaign", {"niche": "x"})
                body = {"niche": "dentists", "location": "Austin", "model": "gpt-4o-mini"}
                for path in ("approve", "reject"):
                    cid = (await call("start", "POST", "/campaign", body))["campaign_id"]
                    await wait(cid, {"waiting_for_approval"})
                    await call("status_waiting", "GET", f"/campaign/{cid}/status")
                    await call(f"{path}_unauthorized", "POST", f"/campaign/{cid}/{path}",
                               {"decided_by": "mallory", "reason": "x"})
                    await wait(cid, {"waiting_for_approval"})
                    await asyncio.sleep(0.5)
                    await call("status_blocked", "GET", f"/campaign/{cid}/status")
                    await call(path, "POST", f"/campaign/{cid}/{path}", {})
                    await wait(cid, {"completed", "rejected"})
                    await call("status_" + {"approve": "approved", "reject": "rejected"}[path], "GET", f"/campaign/{cid}/status")
                    await call("no_pending", "POST", f"/campaign/{cid}/{path}", {})
                await call("campaigns", "GET", "/campaigns")
    finally:
        await env.shutdown()
    return log


async def main() -> None:
    out = {
        "twilio": await twilio(),
        "schema_prompt": schema_prompt(RankedLeadList),
        "leads": lead_texts(),
        "workflow_inputs": [
            {"args": [n, l, c, k], "input": build_workflow_input(n, l, c, LeadFlowConfig(leads_per_source=k)).model_dump()}
            for n, l, c, k in ((name(), name(), f"lf-{i:012x}", rng.randint(1, 9)) for i in range(5))
        ],
        "routes": await routes(),
    }
    path = Path(__file__).with_name("python.json")
    path.write_text(json.dumps(out, indent=2, ensure_ascii=True) + "\n")


asyncio.run(main())
