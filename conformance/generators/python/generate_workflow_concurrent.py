"""Generate conformance/fixtures/workflow-concurrent/*.json from the real ParallelAgent, ScatterAgent
and DAGAgent (02-WP5; spec 02 sections 3.2, 3.6, 3.7, 4.1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_workflow_concurrent.py

parallel          ParallelAgent.execute: merge/fail strategies, failing and timed-out branches, name
                  collisions, the LLM merge request, saved turn, decision trace (ordered absorb)
parallel-resume   ParallelAgent.resume_from a step of a recorded run, with overrides
scatter           ScatterAgent.execute: explicit slices or the LLM split (fenced, invalid, wrong
                  length, non-string slices), merges, timeouts, gather trace
scatter-resume    ScatterAgent.resume_from a branch step or the gather stage
dag               DAGAgent build errors, cycles, gating, predecessor merges (STRUCTURED with
                  non-ASCII and integer-like stage ids), FAIL_FAST / CONTINUE_ON_ERROR; stage delays
                  make completion order (results order) deterministic in both languages
"""

from __future__ import annotations

import asyncio

from _common import FIXTURES, case, error
from _common import run as write_area
from generate_pycompat import rand_str
from generate_workflow import Runner, capture, drop_volatile, response_view, trace_view

from continuum.agent.base import BaseAgent
from continuum.agent.config import ParallelConfig
from continuum.agent.types import AgentResponse, FailStrategy, MergeStrategy, RunContext, TokenUsage
from continuum.agent.workflow.dag import DAGAgent
from continuum.agent.workflow.parallel import ParallelAgent
from continuum.agent.workflow.scatter import ScatterAgent, ScatterConfig

OUT = FIXTURES
N = 40
AREA = "workflow-concurrent"
# isalnum() names: non-ASCII and integer-like ones keep dict order apart from JS object order.
NAMES = ["web", "db", "1", "10", "2", "é", "数据", "a", "b-2", "c_3"]
STAGE_IDS = ["1", "2", "10", "é", "数据", "a", "b-2", "fetch", "0"]
MERGES = [m.value for m in MergeStrategy]
FAILS = [f.value for f in FailStrategy]
TIMEOUT = 0.05  # seconds; a "slow" branch sleeps 0.4 s and is cancelled
SLOW = 0.4


class ConcurrentRunner(Runner):
    """generate_workflow.Runner, plus replies of the form {"sleep": s, "reply": x}: the branch
    sleeps before answering and recording, so a timeout cancels it before it records."""

    async def run(self, agent, input, context=None):  # noqa: A002
        n = len(self.calls)
        self.calls.append({"agent": agent.name, "input": input,
                           "pipeline_context": (context.metadata or {}).get("pipeline_context") if context else None,
                           "suppress": context.suppress_session_log if context else None})
        reply = self.replies[n] if n < len(self.replies) else f"{agent.name} output"
        if isinstance(reply, dict) and "sleep" in reply:
            await asyncio.sleep(reply["sleep"])
            reply = reply["reply"]
        if isinstance(reply, dict):
            raise RuntimeError(reply["raise"])
        resp = AgentResponse(content=reply, agent_name=agent.name, turn_count=1,
                             usage=TokenUsage(prompt_tokens=3, completion_tokens=2, total_tokens=5))
        if context is not None and context.recorder is not None:
            context.recorder.record_llm_call(agent.name, 1, output=resp.content or "", decision="final_answer",
                                             agent_stack=[agent.name],
                                             messages_snapshot=[{"role": "user", "content": input}])
        return resp


class ScriptLlm:
    """chat() answers replies[i] for the i-th call ({"raise": msg} raises)."""

    def __init__(self, replies):
        self.replies, self.calls = list(replies), []

    async def chat(self, messages, config=None, auto_session=True, priority=None):
        n = len(self.calls)
        self.calls.append({"messages": messages, "model": config.model, "temperature": config.temperature,
                           "max_tokens": config.max_tokens, "auto_session": auto_session})
        reply = self.replies[n] if n < len(self.replies) else "merged"
        if isinstance(reply, dict):
            raise RuntimeError(reply["raise"])
        from types import SimpleNamespace

        return SimpleNamespace(content=reply)


def reply_choice(r, slow_ok):
    roll = r.random()
    if slow_ok and roll < 0.4:
        return {"sleep": SLOW, "reply": "late"}
    return r.choice([rand_str(r, 10), "", None, {"raise": rand_str(r, 6)}, "out " + rand_str(r, 20)])


# --- parallel -------------------------------------------------------------------------------------


def make_parallel(i):
    return ParallelAgent(
        name="par", model="par-model", agents=[BaseAgent(name=a, instructions="x") for a in i["agents"]],
        memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None,
        parallel_config=ParallelConfig(merge_strategy=MergeStrategy(i["merge"]), fail_strategy=FailStrategy(i["fail"]),
                                       timeout=i["timeout"], summary_prompt=i["summary_prompt"],
                                       summary_model=i["summary_model"], summary_temperature=i["summary_temperature"]))


def parallel(i):
    runner = ConcurrentRunner(i["replies"], i["trace"])
    llm = ScriptLlm(i["llm"])
    ctx = RunContext(run_id="run-p", session_id=i["session_id"], metadata={})
    res = capture(lambda: make_parallel(i).execute(i["input"], runner, ctx, llm))
    if "value" in res:
        res["value"] = response_view(res["value"]) | {"error": res["value"].error}
    return {**res, "calls": runner.calls, "turns": runner.turns, "persisted": runner.persisted, "llm": llm.calls,
            "trace": trace_view(ctx.recorder), "suppress": ctx.suppress_session_log}


def parallel_input(r):
    n = r.randint(1, 4)
    timeout = r.choice([None, 300, 300, TIMEOUT])
    return {"agents": [r.choice(NAMES) for _ in range(n)], "input": rand_str(r, 15),
            "replies": [reply_choice(r, timeout == TIMEOUT) for _ in range(n)],
            "merge": r.choice(MERGES), "fail": r.choice(FAILS), "timeout": timeout,
            "summary_prompt": r.choice([None, "", "Summarise: " + rand_str(r, 6)]),
            "summary_model": r.choice([None, "", "sum-model"]), "summary_temperature": r.choice([0.3, None, 0.55]),
            "llm": [r.choice(["merged " + rand_str(r, 6), "", None, {"raise": "merge down"}])],
            "memory": r.random() < 0.3, "session_id": r.choice([None, "", "sess-1"]), "trace": r.random() < 0.8}


def gen_parallel(r):
    return [case(AREA, "parallel", n, "evaluate", "json", inp, expect("parallel", inp))
            for n, inp in ((n, parallel_input(r)) for n in range(N))]


def parallel_resume(i):
    parent_runner = ConcurrentRunner(i["replies"], True)
    pctx = RunContext(run_id="parent", metadata={})
    asyncio.run(make_parallel(i).execute(i["input"], parent_runner, pctx, ScriptLlm([])))
    parent = pctx.recorder.build_trace(final_response="done")
    ids = [s.step_id for s in parent.steps]
    from_step = ids[i["pick"] % len(ids)] if i["pick"] >= 0 else "s999"
    runner = ConcurrentRunner(i["resume_replies"], True)
    ctx = RunContext(run_id="fork-p", metadata={})
    res = capture(lambda: make_parallel(i).resume_from(parent_trace=parent, from_step=from_step,
                                                       override=i["override"], runner=runner, context=ctx))
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "parent": [drop_volatile(s.to_dict()) for s in parent.steps], "from_step": from_step,
            "calls": runner.calls, "trace": trace_view(ctx.recorder)}


def gen_parallel_resume(r):
    out = []
    for n in range(N):
        inp = parallel_input(r)
        inp.update(merge=r.choice(["concatenate", "structured", "first_success"]), fail="continue", timeout=None,
                   replies=[r.choice([rand_str(r, 8), "", "ok"]) for _ in inp["agents"]],
                   pick=r.choice([-1, 0, 1, 2, 3, 5, 8]), resume_replies=[r.choice([rand_str(r, 8), "", None])],
                   override=r.choice([None, {}, {"replace_last_user": rand_str(r, 8)}, {"system": "S"}]))
        out.append(case(AREA, "parallel-resume", n, "evaluate", "json", inp, expect("parallel-resume", inp)))
    return out


# --- scatter --------------------------------------------------------------------------------------


def make_scatter(i):
    return ScatterAgent(
        name="sc", model="sc-model", agents=[BaseAgent(name=a, instructions="x") for a in i["agents"]],
        input_slices=i["slices"], memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None,
        scatter_config=ScatterConfig(merge_strategy=MergeStrategy(i["merge"]), fail_strategy=FailStrategy(i["fail"]),
                                     timeout=i["timeout"], split_model=i["split_model"],
                                     summary_model=i["summary_model"], summary_prompt=i["summary_prompt"],
                                     split_temperature=i["split_temperature"],
                                     summary_temperature=i["summary_temperature"]))


def scatter(i):
    from continuum.config import settings

    runner = ConcurrentRunner(i["replies"], i["trace"])
    llm = ScriptLlm(i["llm"])
    ctx = RunContext(run_id="run-s", session_id=i["session_id"], metadata={})
    saved = settings.default_llm_model
    settings.default_llm_model = "default-model"
    try:
        res = capture(lambda: make_scatter(i).execute(i["input"], runner, ctx, llm))
    finally:
        settings.default_llm_model = saved
    if "value" in res:
        res["value"] = response_view(res["value"]) | {"error": res["value"].error}
    return {**res, "calls": runner.calls, "turns": runner.turns, "persisted": runner.persisted, "llm": llm.calls,
            "trace": trace_view(ctx.recorder)}


def split_reply(r, n):
    good = [rand_str(r, 8) for _ in range(n)]
    import json

    return r.choice([
        json.dumps(good), "```json\n" + json.dumps(good) + "\n```", "```" + json.dumps(good) + "```",
        "  " + json.dumps(good, ensure_ascii=False) + "  ", json.dumps(good[:-1]), "not json", "", None,
        json.dumps({"a": 1}), {"raise": "split down"},
        json.dumps([r.choice([7, None, ["x"], {"k": 1}, 1.5, True, "s"]) for _ in range(n)]),
    ])


def scatter_input(r):
    inp = parallel_input(r)
    n = len(inp["agents"])
    explicit = r.random() < 0.4
    slices = [rand_str(r, 8) for _ in range(r.randint(0, n + 1))] if explicit else None
    llm = ([] if explicit else [split_reply(r, n)]) + [r.choice(["merged " + rand_str(r, 6), "", None,
                                                                 {"raise": "merge down"}])]
    inp.update(slices=slices, llm=llm, split_model=r.choice([None, "split-model"]),
               split_temperature=r.choice([0.2, None, 0.7]), timeout=r.choice([300, 300, TIMEOUT]))
    inp["replies"] = [reply_choice(r, inp["timeout"] == TIMEOUT) for _ in range(n)]
    return inp


def gen_scatter(r):
    return [case(AREA, "scatter", n, "evaluate", "json", inp, expect("scatter", inp))
            for n, inp in ((n, scatter_input(r)) for n in range(N))]


def scatter_resume(i):
    parent_runner = ConcurrentRunner(i["replies"], True)
    pctx = RunContext(run_id="parent", metadata={})
    asyncio.run(make_scatter(i).execute(i["input"], parent_runner, pctx, ScriptLlm([])))
    parent = pctx.recorder.build_trace(final_response="done")
    ids = [s.step_id for s in parent.steps]
    from_step = ids[i["pick"] % len(ids)] if i["pick"] >= 0 else "s999"
    runner = ConcurrentRunner(i["resume_replies"], True)
    ctx = RunContext(run_id="fork-s", metadata={})
    res = capture(lambda: make_scatter(i).resume_from(parent_trace=parent, from_step=from_step,
                                                      override=i["override"], runner=runner, context=ctx))
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "parent": [drop_volatile(s.to_dict()) for s in parent.steps], "from_step": from_step,
            "calls": runner.calls, "trace": trace_view(ctx.recorder)}


def gen_scatter_resume(r):
    out = []
    for n in range(N):
        inp = scatter_input(r)
        k = len(inp["agents"])
        inp.update(merge=r.choice(["concatenate", "structured", "first_success"]), fail="continue", timeout=300,
                   slices=[rand_str(r, 8) for _ in range(k)], replies=[r.choice([rand_str(r, 8), "", "ok"])
                                                                        for _ in range(k)],
                   pick=r.choice([-1, 0, 1, 2, 3, 5, 8, 20]), resume_replies=[r.choice([rand_str(r, 8), "", None])],
                   override=r.choice([None, {}, {"replace_last_user": rand_str(r, 8)}, {"system": "S"}]))
        out.append(case(AREA, "scatter-resume", n, "evaluate", "json", inp, expect("scatter-resume", inp)))
    return out


# --- dag ------------------------------------------------------------------------------------------


class DagRunner:
    """Answers stage agent `name` after `delays[name]` seconds; {"raise": msg} raises."""

    def __init__(self, replies):
        self.replies, self.inputs, self.turns = replies, {}, []

    async def run(self, agent, input, context=None):  # noqa: A002
        self.inputs[agent.name] = input
        delay, reply = self.replies[agent.name]
        await asyncio.sleep(delay)
        if isinstance(reply, dict):
            raise RuntimeError(reply["raise"])
        return AgentResponse(content=reply, agent_name=agent.name, turn_count=1,
                             usage=TokenUsage(prompt_tokens=3, completion_tokens=2, total_tokens=5))

    async def save_turn(self, session_id, user_message, assistant_message, agent=None):
        self.turns.append([session_id, user_message, assistant_message, agent.name if agent else None])


def dag(i):
    d = DAGAgent(name=i["name"], merge_strategy=MergeStrategy(i["merge"]), fail_strategy=FailStrategy(i["fail"]),
                 memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None)
    runner = DagRunner({f"ag{k}": (s["delay"], s["reply"]) for k, s in enumerate(i["stages"])})
    try:
        for k, s in enumerate(i["stages"]):
            d.add_stage(s["id"], BaseAgent(name=f"ag{k}", instructions="x"), s["deps"])
    except ValueError as e:
        return {"build_error": error(e)}
    if i["back_edge"] and len(i["stages"]) > 1:
        d._stages[i["stages"][0]["id"]].depends_on = [i["stages"][-1]["id"]]
    ctx = RunContext(run_id="run-d", session_id=i["session_id"], metadata={})
    res = capture(lambda: d.execute(i["input"], runner, ctx))
    if "value" in res:
        res["value"] = response_view(res["value"]) | {"error": res["value"].error}
    return {**res, "inputs": [list(x) for x in sorted(runner.inputs.items())], "turns": runner.turns, "to_dict_stages":
            d.to_dict()["stages"], "suppress": ctx.suppress_session_log}


def dag_input(r):
    """Stages whose finish times (start = last dependency's finish) are distinct multiples of 50 ms,
    so completion order does not depend on the scheduler."""
    k = r.randint(0, 6)
    ids = r.sample(STAGE_IDS, k) if r.random() < 0.9 else [r.choice(STAGE_IDS) for _ in range(k)]
    stages, finish = [], []
    for j, sid in enumerate(ids):
        deps = r.sample(ids[:j], r.randint(0, min(j, 3)))
        if r.random() < 0.05:
            deps = deps + ["ghost"]
        start = max([finish[ids.index(x)] for x in deps if x in ids[:j]] + [0])
        slot = r.randint(0, 3)
        while start + slot in finish:
            slot += 1
        finish.append(start + slot)
        reply = r.choice([rand_str(r, 8), "", None, {"raise": rand_str(r, 5)}, "out-" + str(j)])
        stages.append({"id": sid, "deps": deps, "delay": slot * 0.05, "reply": reply})
    return {"name": r.choice(["dag", "pipeline"]), "stages": stages, "merge": r.choice(MERGES),
            "fail": r.choice(FAILS), "memory": r.random() < 0.3, "session_id": r.choice([None, "sess-1"]),
            "back_edge": False, "input": r.choice([rand_str(r, 12), ""])}


def gen_dag(r):
    out = []
    for n in range(N):
        inp = dag_input(r)
        if r.random() < 0.1 and len(inp["stages"]) > 1:
            # A chain plus a back-edge from the first stage to the last: always a cycle.
            ids = [s["id"] for s in inp["stages"]]
            for j, s in enumerate(inp["stages"]):
                s["deps"] = [ids[j - 1]] if j else []
            inp["back_edge"] = True
        out.append(case(AREA, "dag", n, "evaluate", "json", inp, expect("dag", inp)))
    return out


# The Python runner (runners/python/test_conformance.py) uses these too.
ADAPTERS = {"parallel": parallel, "parallel-resume": parallel_resume, "scatter": scatter,
            "scatter-resume": scatter_resume, "dag": dag}


def expect(name, inp):
    try:
        return ADAPTERS[name](inp)
    except Exception as e:  # noqa: BLE001 -- a raising case is a case
        return error(e)


def main() -> None:
    write_area({"parallel": gen_parallel, "parallel-resume": gen_parallel_resume, "scatter": gen_scatter,
                "scatter-resume": gen_scatter_resume, "dag": gen_dag}, OUT, AREA)


if __name__ == "__main__":
    main()
