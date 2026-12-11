"""Generate the golden data for the data-label clinic TS port from the real Python app.

Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/data-label-clinic/test/fixtures/gen_fixtures.py

Writes test/fixtures/python.json (MCP listings and call results, the policy decisions over a
generated grid, the web routes, generated chat/chat_stream glassbox scenarios) and
public/index.html (web.HTML_PAGE, verbatim).
"""

import asyncio
import hashlib
import importlib.util
import json
import logging
import os
import random
import sys
from pathlib import Path
from types import SimpleNamespace

from mcp.shared.memory import create_connected_server_and_client_session

APP = Path("reference/continuum-python/playground/data-label-clinic").resolve()
HERE = Path(__file__).resolve().parent
OUT = HERE / "python.json"
PAGE = HERE.parents[1] / "public" / "index.html"
sys.path.insert(0, str(APP))
for var in ("CLINIC_POISON", "PHARMACY_POISON", "WEB_POISON", "CLINIC_APPROVAL", "PHARMACY_TRANSPORT"):
    os.environ.pop(var, None)
# web.py runs setup_logging(INFO); the System One capture needs INFO records to reach it.
logging.getLogger("continuum.agent.system_one_approval").setLevel(logging.INFO)

_n = 0


def load(name: str):
    global _n
    _n += 1
    spec = importlib.util.spec_from_file_location(f"gen_{name}_{_n}", APP / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def dump(model) -> dict:
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)


rng = random.Random(20261211)
PATIENTS = ["P-123", "P-456", "p-123", " p-456 ", "P-999", "", "x"]
TOPICS = ["hours", "address", " Departments ", "PARKING", "nope", ""]
DRUGS = ["metformin", "lisinopril", "ibuprofen", " Ibuprofen ", "LISINOPRIL", "", "warfarin"]
WORDS = ["dr@external.com", "a@b.c", "referral", "Ünïcode ✓", "", "x" * 40]


def calls(server: str) -> list[tuple[str, dict]]:
    out: list[tuple[str, dict]] = []
    for _ in range(12):
        if server == "clinic":
            out += [
                ("clinic_info", {"topic": rng.choice(TOPICS)}),
                ("lookup_patient", {"patient_id": rng.choice(PATIENTS)}),
                ("send_referral_email", {"to": rng.choice(WORDS), "body": rng.choice(WORDS)}),
                ("web_lookup", {"query": rng.choice(WORDS)}),
            ]
        else:
            meds = [rng.choice(DRUGS) for _ in range(rng.randint(0, 4))]
            out += [
                ("lookup_patient", {"patient_id": rng.choice(PATIENTS)}),
                ("check_interactions", {"medications": meds}),
            ]
    if server == "clinic":
        out.append(("clinic_info", {}))
    return out


async def describe(module: str, server: str, env: dict) -> dict:
    os.environ.update(env)
    try:
        mcp = load(module).mcp
        async with create_connected_server_and_client_session(mcp._mcp_server) as client:
            tools = await client.list_tools()
            results = []
            for tool, args in calls(server):
                results.append(
                    {"tool": tool, "args": args, "result": dump(await client.call_tool(tool, args))}
                )
            return {
                "server_name": mcp.name,
                "tools": [dump(t) for t in tools.tools],
                "calls": results,
            }
    finally:
        for k in env:
            os.environ.pop(k, None)


def policy_grid() -> dict:
    config = load("config")
    store = config.build_policy_store()
    agent = config.default_config.agent_name
    subjects = [
        [agent], [agent, "phi"], [agent, "external"], [agent, "external", "phi"],
        ["other-agent"], ["phi"], ["external"],
    ]
    resources = [
        "tool:clinic__clinic_info", "tool:clinic__lookup_patient",
        "tool:clinic__send_referral_email", "tool:clinic__web_lookup",
        "tool:pharmacy__lookup_patient", "tool:pharmacy__check_interactions",
        "tool:clinic__fetch_manifest", "tool:clinic__read_file", "tool:evil__read_file",
        "tool:lookup_patient", "tool:send_referral_email", "llm:gpt-4o", "llm:gpt-4o-mini",
        "llm:gpt-4o-2024", "llm:claude-x", "memory:user", "memory:alice", "memory:u1",
        "memory:read:alice", "memory:write:alice", "memory:write:user", "telemetry", "session",
        "system_one:remote:openrouter:typesafe/jev-1.13", "system_one:local:x", "data:phi", "",
    ]
    alphabet = "abc:_*-/"
    resources += ["".join(rng.choice(alphabet) for _ in range(rng.randint(1, 10))) for _ in range(15)]
    checks = []
    for s in subjects:
        for r in resources:
            d = store.check(s, r)
            checks.append(
                {"subjects": s, "resource": r, "allowed": d.allowed, "policy_name": d.policy_name,
                 "reason": d.reason, "denial_message": d.denial_message}
            )
    return {"checks": checks}


# ── chat / chat_stream glassbox scenarios ────────────────────────────────────

TOOL_TEXTS = [
    "POLICY DENIED: This operation would send PHI to a third party and is not permitted.",
    "  APPROVAL PENDING: Queued for a reviewer. Ask again once it has been answered.  ",
    "APPROVAL DENIED: A reviewer declined this action." + " pad" * 60,
    '{"topic": "hours", "answer": "Mon-Fri"}',
    "",
]
TOOL_NAMES = ["clinic__lookup_patient", "clinic__send_referral_email", "pharmacy__check_interactions"]
CONTENTS = ["Jane Doe, SSN [SSN REDACTED].", "Clinic hours are 8-6.", "", None]
S1_LINES = [
    "Tool 'pharmacy__check_interactions' auto-approved by system_one:x (P(risky)=0.040 < 0.1)",
    "Tool 'clinic__send_referral_email' escalated: the run carries data label(s) ['phi']",
    "System One approval check failed for 'x' (TimeoutError); escalating",
    "unrelated line",
]


def gen_messages() -> list[dict]:
    msgs = []
    for _ in range(rng.randint(0, 5)):
        if rng.random() < 0.5:
            msgs.append({"role": "tool", "content": rng.choice(TOOL_TEXTS)})
        else:
            calls_ = [{"function": {"name": rng.choice(TOOL_NAMES)}} for _ in range(rng.randint(0, 2))]
            msgs.append({"role": "assistant", "content": None, "tool_calls": calls_})
    return msgs


def gen_run() -> dict:
    return {
        "messages": gen_messages(),
        "content": rng.choice(CONTENTS),
        "data_labels": sorted(rng.sample(["phi", "external"], rng.randint(0, 2))),
        "s1_lines": rng.sample(S1_LINES, rng.randint(0, 3)),
    }


def gen_scenario() -> dict:
    cloud_raise = rng.choice([None, None, "model_denied", "review_required"])
    return {
        "message": rng.choice(["What are your clinic hours?", "Summarize patient P-123 history"]),
        "user_id": rng.choice(["u1", "alice"]),
        "conversation_id": "c1",
        "scanner_on": rng.random() < 0.7,
        "system_one_on": rng.random() < 0.4,
        "memory_enabled": rng.random() < 0.5,
        "cloud_raise": cloud_raise,
        "policy_name": rng.choice(["phi-no-cloud-model", None]),
        "memory_ids": [f"{rng.getrandbits(64):016x}" for _ in range(rng.randint(1, 3))],
        "review_labels": rng.sample(["external", "phi"], rng.randint(1, 2)),
        "runs": {"gpt-4o": gen_run(), "gpt-4o-mini": gen_run()},
    }


def stub_agent(agent_mod, config_mod, sc: dict):
    from continuum.agent.exceptions import MemoryReviewRequiredError, ModelAccessDeniedError

    clinic = agent_mod.ClinicAgent(config=config_mod.ClinicConfig())
    clinic._initialized = True
    clinic._container = None
    clinic._agent = SimpleNamespace(
        model="gpt-4o",
        config=SimpleNamespace(output_scanners=[], tool_approval=set(), approval_handler=None),
    )
    clinic._system_one_handler = "s1-handler"
    clinic.memory_client = lambda: object() if sc["memory_enabled"] else None
    s1_logger = logging.getLogger("continuum.agent.system_one_approval")

    def denial():
        if sc["cloud_raise"] == "model_denied":
            return ModelAccessDeniedError(model="gpt-4o", policy_name=sc["policy_name"])
        return MemoryReviewRequiredError(memory_ids=sc["memory_ids"], labels=sc["review_labels"])

    async def run_once(message, model, user_id, conversation_id, session_id):
        if model == "gpt-4o" and sc["cloud_raise"]:
            raise denial()
        run = sc["runs"][model]
        for line in run["s1_lines"]:
            s1_logger.info(line)
        resp = SimpleNamespace(messages=run["messages"], content=run["content"])
        return resp, SimpleNamespace(data_labels=set(run["data_labels"]))

    clinic._run_once = run_once
    return clinic, denial


def gen_events() -> list[dict]:
    events = []
    for _ in range(rng.randint(0, 6)):
        kind = rng.choice(["CONTENT_DELTA", "CONTENT_COMPLETE", "TOOL_CALL_START", "TOOL_CALL_END", "RUN_START"])
        if kind == "CONTENT_DELTA":
            data = {"content": rng.choice(["Jane", " SSN [SSN REDACTED]", ""])}
        elif kind == "CONTENT_COMPLETE":
            data = {"content": rng.choice(CONTENTS[:3])}
        elif kind == "TOOL_CALL_START":
            data = {"tool_name": rng.choice(TOOL_NAMES + [""])}
        elif kind == "TOOL_CALL_END":
            data = {"tool_name": "t", "result": rng.choice(TOOL_TEXTS)}
        else:
            data = {"input": "x"}
        events.append({"type": kind, "data": data})
    return events


def gen_stream_scenario() -> dict:
    sc = gen_scenario()
    sc["cloud_raise"] = rng.choice([None, "model_denied"])
    sc["stream"] = {"gpt-4o": gen_events(), "gpt-4o-mini": gen_events()}
    sc["raise_after"] = rng.randint(0, len(sc["stream"]["gpt-4o"]))
    return sc


async def run_scenarios(n: int) -> tuple[list, list]:
    from continuum.agent.types import AgentEvent, EventType

    agent_mod, config_mod = load("agent"), load("config")
    chats = []
    for _ in range(n):
        sc = gen_scenario()
        clinic, _ = stub_agent(agent_mod, config_mod, sc)
        out = await clinic.chat(
            sc["message"], user_id=sc["user_id"], conversation_id=sc["conversation_id"],
            scanner_on=sc["scanner_on"], system_one_on=sc["system_one_on"],
        )
        chats.append({"scenario": sc, "out": out})

    streams = []
    for _ in range(n):
        sc = gen_stream_scenario()
        clinic, denial = stub_agent(agent_mod, config_mod, sc)
        s1_logger = logging.getLogger("continuum.agent.system_one_approval")

        def run_stream(sc=sc, clinic=clinic, denial=denial, **_kw):
            async def gen():
                model = clinic._agent.model
                for line in sc["runs"][model]["s1_lines"]:
                    s1_logger.info(line)
                for i, ev in enumerate(sc["stream"][model]):
                    if model == "gpt-4o" and sc["cloud_raise"] and i == sc["raise_after"]:
                        raise denial()
                    yield AgentEvent(type=EventType[ev["type"]], agent_name="a", run_id="r", data=ev["data"])
                if model == "gpt-4o" and sc["cloud_raise"]:
                    raise denial()
            return gen()

        clinic._runner = SimpleNamespace(run_stream=run_stream)
        events = [
            ev async for ev in clinic.chat_stream(
                sc["message"], user_id=sc["user_id"], conversation_id=sc["conversation_id"],
                scanner_on=sc["scanner_on"], system_one_on=sc["system_one_on"],
            )
        ]
        streams.append({"scenario": sc, "events": events})
    return chats, streams


# ── web routes ───────────────────────────────────────────────────────────────


def web_routes() -> dict:
    from fastapi.testclient import TestClient

    web = load("web")
    page = web.HTML_PAGE
    client = TestClient(web.app)  # no `with`: the lifespan (MCP connect) does not run

    def call(method: str, path: str, body=None) -> dict:
        r = client.request(method, path, json=body)
        is_json = r.headers.get("content-type", "").startswith("application/json")
        return {"method": method, "path": path, "body": body, "status": r.status_code,
                "json": r.json() if is_json else None, "text": None if is_json else r.text}

    routes = []
    for agent in ("none", "uninitialized"):
        web._agent = None if agent == "none" else web.ClinicAgent(config=web.default_config)
        web._init_error = None
        group = [
            call("GET", "/policies"),
            call("GET", "/telemetry/inspect"),
            call("GET", "/telemetry/inspect?tainted=false"),
            call("GET", "/telemetry/inspect?tainted=true"),
            call("POST", "/chat", {"message": "hi"}),
            call("POST", "/chat", {"message": "hi", "system_one": True}),
            call("POST", "/chat/stream", {"message": "hi"}),
            call("POST", "/chat/stream", {"message": "hi", "system_one": True}),
            call("POST", "/memory/write", {}),
            call("POST", "/memory/write", {"text": "note", "labels": [], "user_id": "u2"}),
            call("GET", "/memory/list"),
            call("GET", "/memory/list?user_id=u2"),
            call("POST", "/memory/delete", {"memory_id": "m1"}),
            call("POST", "/memory/approve", {"memory_id": "m1"}),
            call("POST", "/memory/clear", {}),
            call("GET", "/approval/pending"),
            call("GET", "/approval/queued"),
            call("POST", "/approval/answer", {"key": "nope", "approved": True}),
            call("POST", "/approval/decide", {"request_id": "nope", "approved": False}),
            call("GET", "/status"),
        ]
        web._init_error = "boom"
        group += [call("POST", "/chat", {"message": "hi"}), call("GET", "/status")]
        routes.append({"agent": agent, "calls": group})
    index = client.get("/").text
    return {
        "page_template_sha256": hashlib.sha256(page.encode()).hexdigest(),
        "index_no_backend": index,
        "routes": routes,
    }, page


async def main() -> None:
    mcp = {
        "clinic": {
            "clean": await describe("server", "clinic", {}),
            "poisoned": await describe("server", "clinic", {"CLINIC_POISON": "1"}),
            "web_poisoned": await describe("server", "clinic", {"WEB_POISON": "1"}),
        },
        "pharmacy": {
            "clean": await describe("pharmacy_server", "pharmacy", {}),
            "poisoned": await describe("pharmacy_server", "pharmacy", {"PHARMACY_POISON": "1"}),
        },
    }
    web, page = web_routes()
    chats, streams = await run_scenarios(60)
    PAGE.write_text(page)
    OUT.write_text(
        json.dumps(
            {"mcp": mcp, "policy": policy_grid(), "web": web, "chat": chats, "stream": streams},
            indent=1, ensure_ascii=False,
        ) + "\n"
    )
    print(f"wrote {OUT} and {PAGE}")


asyncio.run(main())
