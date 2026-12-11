"""Generate the golden response key sets of the Python web app, driven with a scripted LLM.

The real web.py FastAPI app runs in-process (TestClient) with the in-memory trace store; its
state gets a runner whose LLM is a stub and two plain entries (a workflow and a single agent), so
every route answers without MCP, Redis or an API key. Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/decision-trace-timetravel/test/fixtures/gen_web.py
"""

import json
import os
import sys
import time
from pathlib import Path

APP = Path("reference/continuum-python/playground/decision-trace-timetravel").resolve()
OUT = Path(__file__).parent / "web-keys.json"
os.environ.update(
    DECISION_TRACE_STORE="memory", MEMORY_ENABLED="false", PERSIST_RUN_STATE="false"
)
sys.path.insert(0, str(APP))

import web  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from continuum import AgentConfig, AgentMemoryConfig, AgentRunner, BaseAgent  # noqa: E402
from continuum.agent.config import RunnerConfig  # noqa: E402
from continuum.agent.workflow.sequential import SequentialAgent  # noqa: E402
from continuum.llm.types import LLMResponse  # noqa: E402


class StubLLM:
    async def chat(self, **kwargs):
        return LLMResponse(model="stub", content="Books.\nSTATUS=CONTROL_ISSUE\nDECISION: CONTROL_ISSUE")


def agent(name):
    return BaseAgent(
        name=name,
        instructions="Close the books.",
        model="gpt-4o-mini",
        memory_config=AgentMemoryConfig(search_memories=False, store_memories=False),
        config=AgentConfig(log_to_session=False, session_history_turns=0),
    )


def keys(d):
    return sorted(d) if isinstance(d, dict) else None


def main():
    client = TestClient(web.app)  # no `with`: the lifespan (MCP + Redis startup) does not run
    shapes = {"not_ready": keys(client.post("/run", json={"message": "x"}).json())}
    web._enable_trace_settings()
    from continuum.agent.trace import config as trace_config
    from continuum.config import settings

    settings.decision_trace_store = "memory"  # web.py pins "redis"; keep the golden in-process
    trace_config.get_trace_store.cache_clear()
    web.state.runner = AgentRunner(llm_client=StubLLM(), config=RunnerConfig(persist_state=False))
    stages = [agent("seq-a"), agent("seq-b")]
    web.state.entries = {"sequential": SequentialAgent(name="close-sequential", agents=stages)}
    web.state.entries["handoff"] = agent("ho-triage")
    for a in [*stages, web.state.entries["handoff"]]:
        web.state.runner.register_agent(a)
    web.state.ready = True

    shapes["status"] = keys(client.get("/status").json())
    shapes["bad_mode"] = keys(client.post("/run", json={"mode": "nope", "message": "x"}).json())
    shapes["missing_trace"] = keys(client.get("/trace/none").json())
    shapes["missing_diff"] = keys(client.get("/diff", params={"before": "a", "after": "b"}).json())
    out = {}
    for mode in ("sequential", "handoff"):
        run = client.post("/run", json={"mode": mode, "message": "Run the April close."}).json()
        step = run["trace"]["steps"][-1]["step_id"]
        fork = client.post(
            "/fork",
            json={"run_id": run["run_id"], "from_step": step, "override": {"replace_last_user": "y"}},
        ).json()
        branch = client.post(
            "/branch",
            json={"run_id": run["run_id"], "from_step": step, "branches": [{"label": "b1"}]},
        ).json()
        time.sleep(0.5)  # TestClient's portal runs the fire-and-forget branch task
        trace = client.get(f"/trace/{run['run_id']}").json()
        diff = client.get("/diff", params={"before": run["run_id"], "after": fork["run_id"]}).json()
        runs = client.get("/runs").json()
        out[mode] = {
            "run": keys(run),
            "run.trace": keys(run["trace"]),
            "fork": keys(fork),
            "branch": keys(branch),
            "trace": keys(trace),
            "diff": keys(diff),
            "diff.diff": keys(diff["diff"]),
            "diff.diff.savings": keys(diff["diff"]["savings"]),
            "runs": keys(runs),
            "runs.runs[]": sorted({k for r in runs["runs"] for k in r}),
            "outcome": run_outcome(runs, run["run_id"]),
        }
    shapes["modes"] = out
    OUT.write_text(json.dumps(shapes, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT}", file=sys.stderr)


def run_outcome(runs, run_id):
    return next(r["outcome"] for r in runs["runs"] if r["run_id"] == run_id)


main()
