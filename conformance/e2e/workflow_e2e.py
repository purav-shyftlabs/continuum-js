"""Phase 4 gate harness: every workflow pattern runs through the REAL Python AgentRunner on cassettes.

Thirteen patterns (spec 02 section 1.1): sequential, parallel, dag, loop, reflection, supervised,
scatter, debate, planner (single-agent mode), planner (agent-pool mode), router (llm), router
(rule_based) and fork (Forkable.resume_from through ``runner.fork`` on a sequential, parallel,
debate, planner or loop parent). Each scenario is generated from a seed; the LLM is the real
``OpenAIProvider`` behind ``LLMClient`` (runner and container), and its traffic goes to the scripted
stub in workflow_e2e_stub.py (no API key here), so every cassette is marked synthetic.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \\
      .cache/py/bin/python conformance/e2e/workflow_e2e.py record|verify

``record`` writes ``conformance/cassettes/workflows/<pattern>-NN.json``: the scenario (``call``), one
interaction per LLM request, and Python's result (``expected``: the response and the serialized
decision trace, normalized). ``verify`` replays every cassette through Python again. The TS twin is
conformance/runners/ts/workflow-e2e.test.ts. For the cross-language trace check
(conformance/runners/ts/workflow-trace-interop.test.ts), with DECISION_TRACE_STORE=redis:

    workflow_e2e.py parent <fork scenario>          # run the parent, print its run id
    workflow_e2e.py fork <fork scenario> <run_id>   # fork a parent read from Redis, print the result
"""

from __future__ import annotations

import asyncio
import contextlib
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
TRACE_ENV = {"DECISION_TRACE_ENABLED": "true", "DECISION_TRACE_DETAIL": "full",
             "DECISION_TRACE_STORE": "memory", "DECISION_TRACE_CHECKPOINT": "true"}
if __name__ == "__main__":
    os.environ.update(OPENAI_API_KEY=KEY, LANGFUSE_ENABLED="false", MEMORY_ENABLED="false")
    for k, v in TRACE_ENV.items():
        os.environ.setdefault(k, v)  # the interop test sets DECISION_TRACE_STORE=redis
    os.environ.setdefault("LOG_LEVEL", "ERROR")

from _cassettes import Cassette, _http_modules, use_cassette  # noqa: E402
from workflow_e2e_stub import openai_reply, text  # noqa: E402

DIR = ROOT / "conformance" / "cassettes"
SEED = 20261211
SYNTHETIC = {"synthetic": True, "note": "synthetic, re-record in nightly"}
PATTERNS = ["sequential", "parallel", "dag", "loop", "reflection", "supervised", "scatter", "debate",
            "planner_single", "planner_pool", "router_llm", "router_rule", "fork"]
FORKABLE = ["sequential", "parallel", "debate", "planner_single", "loop"]
PER_PATTERN = 4
MODEL = "gpt-4o-mini"
TOPICS = ["billing refund", "server outage", "weather in Oslo", "café menu", "日本 travel", "alpha project"]


def scenario(pattern: str, i: int) -> dict[str, Any]:
    """One generated scenario: the workflow's shape and options, and the input."""
    r = random.Random(f"{SEED}:workflow:{pattern}:{i}")
    base = pattern if pattern != "fork" else FORKABLE[i % len(FORKABLE)]
    agents = [{"name": f"w{k}-{r.choice(['a', 'b', 'c'])}", "instructions": text(r, 1, 5)} for k in range(r.randint(2, 4))]
    return {
        "name": f"{pattern}-{i:02d}",
        "pattern": pattern,
        "base": base,
        "input": f"{text(r, 1, 5)} {r.choice(TOPICS)}",
        "agents": agents,
        "merge": r.choice(["concatenate", "llm_summarize", "structured"]),
        "pass_full_history": r.random() < 0.5,
        "max_iterations": r.randint(1, 3),
        "max_reflections": r.randint(1, 2),
        "summarise": r.random() < 0.5,
        "truncate_chars": r.choice([None, 8, 40, 2000]),
        "replanning": r.random() < 0.5,
        "max_steps": r.randint(1, 4),
        "fork_pick": r.random(),
        "fork_edit": text(r, 1, 3),
        "seed": f"{SEED}:{pattern}:{i}",
    }


def build(spec: dict[str, Any]) -> tuple[Any, Any]:
    """(runner, workflow) for a scenario; the LLM client is shared by the runner and the container."""
    from continuum.agent.base import BaseAgent
    from continuum.agent.config import (AgentConfig, AgentMemoryConfig, LoopConfig, PlanningConfig,
                                        ReflectionConfig, RouterConfig, SequentialConfig)
    from continuum.agent.runner import AgentRunner
    from continuum.agent.types import FailStrategy, MergeStrategy, Route, TerminationConfig, TerminationType
    from continuum.agent.workflow import (DAGAgent, DebateAgent, LoopAgent, ParallelAgent,
                                          PlannerAgent, ReflectionAgent, RouterAgent, ScatterAgent,
                                          SequentialAgent, SupervisedSequentialAgent)
    from continuum.agent.workflow.debate import DebateConfig
    from continuum.agent.workflow.scatter import ScatterConfig
    from continuum.agent.workflow.supervised import SupervisedConfig
    from continuum.core.container import get_container
    from continuum.llm.client import LLMClient

    llm = LLMClient(enable_langfuse=False)
    get_container().set_llm_client(llm)
    no_mem = AgentMemoryConfig(search_memories=False, store_memories=False)
    cfg = AgentConfig(log_to_session=False)
    subs = [BaseAgent(name=a["name"], instructions=a["instructions"], model=MODEL, config=cfg, memory_config=no_mem)
            for a in spec["agents"]]
    merge = MergeStrategy(spec["merge"])
    kind, name = spec["base"], f"wf-{spec['base']}"
    registry: dict[str, Any] = {}
    if kind == "sequential":
        wf = SequentialAgent(name=name, model=MODEL, agents=subs,
                             sequential_config=SequentialConfig(pass_full_history=spec["pass_full_history"]))
    elif kind == "parallel":
        from continuum.agent.config import ParallelConfig

        wf = ParallelAgent(name=name, model=MODEL, agents=subs, parallel_config=ParallelConfig(merge_strategy=merge))
    elif kind == "dag":
        wf = DAGAgent(name=name, model=MODEL, merge_strategy=merge)
        for k, a in enumerate(subs):
            wf.add_stage(f"s{k}", a, depends_on=[f"s{j}" for j in range(k) if (k + j) % 2 == 1])
    elif kind == "loop":
        wf = LoopAgent(name=name, model=MODEL, agent=subs[0], loop_config=LoopConfig(),
                       termination=TerminationConfig(type=TerminationType.LLM_DECISION,
                                                     max_iterations=spec["max_iterations"]))
    elif kind == "reflection":
        wf = ReflectionAgent(name=name, model=MODEL, agent=subs[0],
                             reflection_config=ReflectionConfig(max_reflections=spec["max_reflections"]))
    elif kind == "supervised":
        wf = SupervisedSequentialAgent(name=name, model=MODEL, agents=subs, supervised_config=SupervisedConfig(
            max_retries=1, fail_strategy=FailStrategy.CONTINUE_ON_ERROR))
    elif kind == "scatter":
        wf = ScatterAgent(name=name, model=MODEL, agents=subs, scatter_config=ScatterConfig(
            merge_strategy=merge, fail_strategy=FailStrategy.CONTINUE_ON_ERROR))
    elif kind == "debate":
        wf = DebateAgent(name=name, model=MODEL, pro_agent=subs[0], con_agent=subs[1], judge_agent=subs[-1],
                         debate_config=DebateConfig(summarise_arguments=spec["summarise"],
                                                    truncate_chars=spec["truncate_chars"]))
    elif kind in ("planner_single", "planner_pool"):
        pc = PlanningConfig(enable_replanning=spec["replanning"], max_steps=spec["max_steps"], replan_on_failure=False)
        pool = kind == "planner_pool"
        wf = PlannerAgent(name=name, model=MODEL, agent=None if pool else subs[0], agents=subs if pool else [],
                          planning_config=pc)
    else:  # router_llm / router_rule
        registry = {a.name: a for a in subs}
        routes = [Route(agent_name=a.name, description=f"{a.name} handles {t}")
                  for a, t in zip(subs, TOPICS, strict=False)]
        strategy = "llm" if kind == "router_llm" else "rule_based"
        wf = RouterAgent(name=name, model=MODEL, routes=routes, fallback_agent_name=subs[-1].name,
                         router_config=RouterConfig(routing_strategy=strategy))
    runner = AgentRunner(llm_client=llm, agent_registry={**registry, wf.name: wf})
    return runner, wf


VOLATILE = {"timestamp", "started_at", "completed_at", "created_at"}
_IDS = re.compile(r"run_[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def normalize(value: Any) -> Any:
    """Wall-clock fields and generated run ids; everything else compared as is."""
    if isinstance(value, dict):
        return {k: ("<ts>" if k in VOLATILE and v is not None else normalize(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [normalize(v) for v in value]
    if isinstance(value, str):
        return _IDS.sub("<id>", value)
    return value


def observe(res: Any) -> dict[str, Any]:
    u = res.usage
    return {"content": res.content, "status": res.status.value, "error": res.error, "turn_count": res.turn_count,
            "agent_name": res.agent_name, "agents_used": list(res.agents_used),
            "usage": [u.prompt_tokens, u.completion_tokens, u.total_tokens],
            "trace": json.dumps(normalize(res.decision_trace), ensure_ascii=False, sort_keys=True)}


async def run(spec: dict[str, Any]) -> dict[str, Any]:
    """Run the scenario (and its fork) and return Python's observable result."""
    from continuum.agent.exceptions import AgentError

    runner, wf = build(spec)
    out: dict[str, Any] = {}
    try:
        res = await runner.run(wf, spec["input"])
        out["response"] = observe(res)
        if spec["pattern"] == "fork":
            steps = [s for s in res.decision_trace["steps"] if s["kind"] != "workflow_step"]
            step = steps[int(spec["fork_pick"] * len(steps))]["step_id"]
            forked = await runner.fork(res.decision_trace["run_id"], step, override={"replace_last_user": spec["fork_edit"]})
            out["fork"] = {"from_step": step, **observe(forked)}
    except (AgentError, ValueError) as e:
        out["raised"] = {"type": type(e).__name__, "message": _IDS.sub("<id>", str(e))}
    return out


@contextlib.contextmanager
def stub(seed: str) -> Iterator[None]:
    """Route the transports to the scripted stub (the record wrapper sits on top)."""
    def patches(mod: Any) -> list[Any]:
        async def handle_async(_t: Any, request: Any) -> Any:
            await request.aread()
            status, headers, content = openai_reply(seed, request)
            return mod.Response(status, headers=headers, content=content, request=request)

        return [mock.patch.object(mod.AsyncHTTPTransport, "handle_async_request", handle_async)]

    with contextlib.ExitStack() as stack:
        for mod in _http_modules():
            for p in patches(mod):
                stack.enter_context(p)
        yield


def all_scenarios() -> list[dict[str, Any]]:
    # one fork per forkable orchestrator
    return [scenario(p, i) for p in PATTERNS for i in range(len(FORKABLE) if p == "fork" else PER_PATTERN)]


async def record(spec: dict[str, Any]) -> None:
    name = f"workflows/{spec['name']}"
    with stub(spec["seed"]), use_cassette(name, mode="record", directory=DIR,
                                          recorded_with={"version": "2.1.0", **SYNTHETIC}) as cas:
        result = await run(spec)
    assert cas is not None
    for it in cas.data["interactions"]:
        it["match"] = {"on": ["method", "url", "body"]}  # strict: the whole canonical body must match
    cas.data["call"] = {**spec, "expected": result}
    cas.save()


async def verify(spec: dict[str, Any]) -> None:
    name = f"workflows/{spec['name']}"
    expected = Cassette(DIR / f"{name}.json", "replay").data["call"]["expected"]
    with use_cassette(name, mode="replay", directory=DIR) as cas:
        got = await run(spec)
    assert got == expected, f"{name}: replay result differs"
    assert cas is not None and cas.unused() == 0, f"{name}: unused interactions"


def _spec(name: str) -> dict[str, Any]:
    return Cassette(DIR / f"workflows/{name}.json", "replay").data["call"]


async def parent_on_store(name: str) -> dict[str, Any]:
    """Run a fork scenario's parent; its trace lands in the configured store."""
    spec = _spec(name)
    runner, wf = build(spec)
    with use_cassette(f"workflows/{name}", mode="replay", directory=DIR):
        res = await runner.run(wf, spec["input"])
    return {"run_id": res.decision_trace["run_id"], "response": observe(res)}


async def fork_from_store(name: str, run_id: str) -> dict[str, Any]:
    """Fork a parent run read from the configured store (the step is picked as in ``run``)."""
    from continuum.agent.trace.config import get_trace_store

    spec = _spec(name)
    runner, _wf = build(spec)
    parent = await get_trace_store().get(run_id)
    assert parent is not None, f"no trace {run_id} in the store"
    steps = [s for s in parent.to_dict()["steps"] if s["kind"] != "workflow_step"]
    step = steps[int(spec["fork_pick"] * len(steps))]["step_id"]
    with use_cassette(f"workflows/{name}", mode="replay", directory=DIR):
        forked = await runner.fork(run_id, step, override={"replace_last_user": spec["fork_edit"]})
    return {"from_step": step, **observe(forked)}


async def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "verify"
    if cmd in ("parent", "fork"):
        out = await (parent_on_store(sys.argv[2]) if cmd == "parent" else fork_from_store(sys.argv[2], sys.argv[3]))
        print(json.dumps(out))
        return
    only = sys.argv[2] if len(sys.argv) > 2 else None
    specs = [s for s in all_scenarios() if only is None or s["name"].startswith(only)]
    for spec in specs:
        await (record(spec) if cmd == "record" else verify(spec))
    print(f"{len(specs)} workflow scenarios {'recorded (synthetic)' if cmd == 'record' else 'verified (replay)'}")


if __name__ == "__main__":
    asyncio.run(main())
