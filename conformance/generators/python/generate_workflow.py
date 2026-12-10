"""Generate conformance/fixtures/workflow/*.json from the real continuum.agent.workflow foundation,
SequentialAgent, RouterAgent and the smart-layer facade (02-WP4; spec 02 sections 3.2, 3.4, 3.6, 3.7).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_workflow.py

forkable             segment_by_markers / branch_outputs_from_trace / resumed_input over generated
                     traces (markers or agent-name transitions, any output type, overrides)
gate-settings        validate_gate_settings(mode, threshold): None or the exact ValueError
quality-gate         system_one_approves(...) with a scripted classifier (P(pass), errors, kill switch)
sequential           SequentialAgent.execute over a scripted runner: result, sub-run inputs,
                     pipeline_context, saved turn, decision trace (no timestamps / span ids), errors
sequential-resume    resume_from a step of a recorded pipeline, with overrides
router               RouterAgent.execute (rule_based / llm / hybrid / custom / fallback): target,
                     priority, LLM request, response, trace, errors
router-resume        RouterAgent.resume_from with forced routes and replaced requests
model-tier           run_model_tier_turn / stream_model_tier_turn with a scripted LLM: content,
                     routing payload (timings dropped), LLM calls, stream kinds
"""

from __future__ import annotations

import asyncio
import copy
import datetime as dt
from unittest import mock

from _common import FIXTURES, case, error, run
from generate_pycompat import rand_str

from continuum.agent.base import BaseAgent
from continuum.agent.config import RouterConfig, SequentialConfig
from continuum.agent.smart_layer.runner_facade import run_model_tier_turn, stream_model_tier_turn
from continuum.agent.trace import types as trace_types
from continuum.agent.trace.recorder import TraceRecorder
from continuum.agent.trace.types import DecisionTrace, StepKind
from continuum.agent.types import AgentResponse, FailStrategy, Route, RunContext, TokenUsage
from continuum.agent.workflow._forkable import (
    branch_outputs_from_trace,
    resumed_input,
    segment_by_markers,
)
from continuum.agent.workflow._quality_gate import system_one_approves, validate_gate_settings
from continuum.agent.workflow.router import RouterAgent
from continuum.agent.workflow.sequential import SequentialAgent

OUT = FIXTURES
N = 40
AREA = "workflow"
NAMES = ["writer", "reviewer", "intake", "a", "b-2", "c_3", "billing", "billing-agent", "tech"]
# ASCII plus a few non-ASCII letters whose lower() agrees in Python and JS.
ROUTER_WORDS = ["refund", "invoice", "bug", "outage", "Billing", "tech", "none", "billing-agent",
                "pay", "ÜBER", "ok", "hello", "crash", "fix", "x"]


def drop_volatile(d):
    d = dict(d)
    d.pop("started_at", None)
    d.pop("span_id", None)
    return d


def trace_view(rec):
    if rec is None:
        return None
    t = rec.trace
    return {"run_id": t.run_id, "root_agent": t.root_agent, "user_query": t.user_query,
            "parent_run_id": t.parent_run_id, "forked_from_step": t.forked_from_step, "edit": t.edit,
            "handoff_chain": t.handoff_chain, "steps": [drop_volatile(s.to_dict()) for s in t.steps]}


def response_view(r):
    return {"content": r.content, "agent_name": r.agent_name, "status": r.status.value, "run_id": r.run_id,
            "turn_count": r.turn_count, "agents_used": r.agents_used,
            "usage": [r.usage.prompt_tokens, r.usage.completion_tokens, r.usage.total_tokens]}


class Runner:
    """The scripted runner the TS adapter mirrors: replies by call index, records one LLM step."""

    def __init__(self, replies, trace, agents=(), llm=None):
        self.replies, self.trace, self.calls, self.turns, self.persisted = list(replies), trace, [], [], 0
        self.registry = {a.name: a for a in agents}
        self.llm_client = llm

    def ensure_recorder(self, context, root, query=""):
        if not self.trace or context.recorder is not None:
            return False
        context.recorder = TraceRecorder(context.run_id, root, query, checkpoint=True)
        return True

    async def persist_decision_trace(self, context, result):
        self.persisted += 1

    async def save_turn(self, session_id, user_message, assistant_message, agent=None):
        self.turns.append([session_id, user_message, assistant_message, agent.name if agent else None])

    def get_agent(self, name):
        return self.registry.get(name)

    async def run(self, agent, input, context=None):  # noqa: A002
        n = len(self.calls)
        self.calls.append({"agent": agent.name, "input": input,
                           "pipeline_context": (context.metadata or {}).get("pipeline_context") if context else None,
                           "suppress": context.suppress_session_log if context else None})
        reply = self.replies[n] if n < len(self.replies) else f"{agent.name} output"
        if isinstance(reply, dict):
            raise RuntimeError(reply["raise"])
        resp = AgentResponse(content=reply, agent_name=agent.name, turn_count=1,
                             usage=TokenUsage(prompt_tokens=3, completion_tokens=2, total_tokens=5))
        if context is not None and context.recorder is not None:
            context.recorder.record_llm_call(agent.name, 1, output=resp.content or "", decision="final_answer",
                                             agent_stack=[agent.name],
                                             messages_snapshot=[{"role": "user", "content": input}])
        return resp


def capture(coro_fn):
    try:
        return {"value": asyncio.run(coro_fn())}
    except Exception as e:  # noqa: BLE001 -- a raising case is a case
        return {"error": error(e)}


# --- forkable -------------------------------------------------------------------------------------


class _FrozenClock(dt.datetime):
    """Pins `created_at` / `started_at` so regenerating the fixture is byte-identical."""

    @classmethod
    def now(cls, tz=None):
        return dt.datetime(2026, 1, 1, tzinfo=dt.UTC)


def gen_trace(r):
    with mock.patch.object(trace_types, "datetime", _FrozenClock):
        return _gen_trace(r)


def _gen_trace(r):
    rec = TraceRecorder("t", "pipe", rand_str(r, 8), checkpoint=True)
    markers = r.random() < 0.7
    stage = 0
    for _ in range(r.randint(0, 9)):
        if markers and r.random() < 0.35:
            decision = r.choice([{"stage": stage, "label": "x"}, {"label": "y"}, "z", None])
            rec.record(StepKind.WORKFLOW_STEP, "pipe", decision=decision)
            stage += r.choice([0, 1, 1, 2])
            continue
        output = r.choice([rand_str(r, 6), "", None, {"k": 1}, 0, 7, [], ["a"], True])
        snap = r.choice([None, [], [{"role": "user", "content": rand_str(r, 6)}],
                         [{"role": "system", "content": "s"}, {"role": "user", "content": r.choice([None, 3, "u"])},
                          {"role": "assistant", "content": "a"}]])
        rec.record(StepKind.LLM_CALL, r.choice(NAMES[:4]), output=output, messages_snapshot=snap)
    return rec.trace.to_dict()


def forkable(i):
    trace = DecisionTrace.from_dict(copy.deepcopy(i["trace"]))
    step_stage, stage_first = segment_by_markers(trace)
    return {"step_stage": [[k, v] for k, v in step_stage.items()],
            "stage_first": [[k, v.step_id] for k, v in stage_first.items()],
            "branch_outputs": [[k, v] for k, v in branch_outputs_from_trace(trace).items()],
            "resumed": [resumed_input(stage_first.get(s), i["override"], "fallback") for s in i["stages"]]}


def gen_forkable(r):
    out = []
    for n in range(N):
        override = r.choice([None, {}, {"replace_last_user": rand_str(r, 5)}, {"system": "S"},
                             {"append": {"role": "user", "content": "app"}}])
        inp = {"trace": gen_trace(r), "override": override, "stages": [0, 1, 2, 5]}
        out.append(case(AREA, "forkable", n, "evaluate", "json-ordered", inp, expect("forkable", inp)))
    return out


# --- quality gate ---------------------------------------------------------------------------------


def gate_settings(i):
    validate_gate_settings(i["mode"], i["threshold"])
    return None


def gen_gate_settings(r):
    out = []
    for n in range(N):
        inp = {"mode": r.choice(["llm", "system_one_classifier", "LLM", "", "system_one", "ü"]),
               "threshold": r.choice([0.9, 1.0, 0.0, -0.5, 1.5, 0.5, 1e-05, r.random(), 2.0])}
        out.append(case(AREA, "gate-settings", n, "evaluate", "json", inp, expect("gate-settings", inp)))
    return out


class Scripted:
    def __init__(self, p):
        from continuum.system_one import SystemOneCapabilities

        self.name, self.p, self.model, self.states = "fake", p, "gate-1", []
        self.capabilities = SystemOneCapabilities(question_types=frozenset({"binary"}), max_questions=None,
                                                  structured_state=True, egress="local", calibrated=False)

    async def classify(self, state, questions):
        from continuum.system_one import SystemOneBackendError, SystemOneRawResult

        self.states.append(state)
        if self.p is None:
            raise SystemOneBackendError("down", backend="fake")
        return SystemOneRawResult(distributions={q: {"true": self.p, "false": 1 - self.p} for q in questions},
                                  raw_confidence={}, model=self.model, usage={})


def quality_gate(i):
    from continuum.config import settings
    from continuum.core.container import get_container, reset_container
    from continuum.system_one.registry import clear_classifier_cache

    settings.system_one_backend = None
    settings.system_one_disabled = i["disabled"]
    reset_container()
    clear_classifier_cache()
    backend = Scripted(i["p"])
    get_container().set_system_one_classifier(backend)
    try:
        p = asyncio.run(system_one_approves(seam="gate", request=i["request"], draft=i["draft"], backend=None,
                                            threshold=i["threshold"], review_criteria=i["review_criteria"]))
        return {"p": p, "states": backend.states}
    finally:
        settings.system_one_disabled = False
        reset_container()
        clear_classifier_cache()


def gen_quality_gate(r):
    out = []
    for n in range(N):
        inp = {"p": r.choice([None, 0.0, 0.5, 0.9, 0.95, 1.0, r.random()]),
               "threshold": r.choice([0.9, 0.5, 1.0, r.random()]), "disabled": r.random() < 0.15,
               "request": rand_str(r, 10), "draft": rand_str(r, 10),
               "review_criteria": r.choice([None, "", rand_str(r, 6)])}
        out.append(case(AREA, "quality-gate", n, "evaluate", "json", inp, expect("quality-gate", inp)))
    return out


# --- sequential -----------------------------------------------------------------------------------


def pipeline(i):
    return SequentialAgent(
        name="pipe", agents=[BaseAgent(name=a, instructions="x") for a in i["agents"]],
        memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None,
        sequential_config=SequentialConfig(pass_full_history=i["full"], fail_strategy=FailStrategy(i["fail"]),
                                           pipeline_context_max_chars=i["max_chars"]))


def sequential(i):
    runner = Runner(i["replies"], i["trace"])
    ctx = RunContext(run_id="run-1", session_id=i["session_id"], metadata=dict(i["metadata"]))
    res = capture(lambda: pipeline(i).execute(i["input"], runner, ctx))
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "calls": runner.calls, "turns": runner.turns, "persisted": runner.persisted,
            "trace": trace_view(ctx.recorder), "metadata": ctx.metadata, "suppress": ctx.suppress_session_log}


def seq_input(r):
    n = r.randint(1, 5)
    replies = [r.choice([rand_str(r, 12), "", None, {"raise": rand_str(r, 6)}, "out " + rand_str(r, 30)])
               for _ in range(n)]
    return {"agents": [r.choice(NAMES) for _ in range(n)], "replies": replies, "input": rand_str(r, 15),
            "full": r.random() < 0.3, "fail": r.choice(["fail_fast", "continue", "require_all"]),
            "max_chars": r.choice([None, 0, 3, 300]), "memory": r.random() < 0.3,
            "session_id": r.choice([None, "", "sess-1"]), "trace": r.random() < 0.7,
            "metadata": r.choice([{}, {"k": "v"}])}


def gen_sequential(r):
    return [case(AREA, "sequential", n, "evaluate", "json", inp, expect("sequential", inp))
            for n, inp in ((n, seq_input(r)) for n in range(N))]


def sequential_resume(i):
    parent_runner = Runner(i["replies"], True)
    pctx = RunContext(run_id="parent", session_id=None, metadata={})
    asyncio.run(pipeline(i).execute(i["input"], parent_runner, pctx))
    parent = pctx.recorder.build_trace(final_response="done")
    ids = [s.step_id for s in parent.steps]
    from_step = ids[i["pick"] % len(ids)] if ids and i["pick"] >= 0 else "s999"
    runner = Runner(i["resume_replies"], True)
    ctx = RunContext(run_id="fork-1", metadata={})
    res = capture(lambda: pipeline(i).resume_from(parent_trace=parent, from_step=from_step,
                                                   override=i["override"], runner=runner, context=ctx))
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "parent": [drop_volatile(s.to_dict()) for s in parent.steps], "from_step": from_step,
            "calls": runner.calls, "trace": trace_view(ctx.recorder)}


def gen_sequential_resume(r):
    out = []
    for n in range(N):
        inp = seq_input(r)
        inp["replies"] = [x if not isinstance(x, dict) else "ok" for x in inp["replies"]]
        inp["fail"] = "continue"
        inp.update(pick=r.choice([-1, 0, 1, 2, 3, 4, 5, 7]),
                   override=r.choice([None, {}, {"replace_last_user": rand_str(r, 8)}, {"system": "S"}]),
                   resume_replies=[rand_str(r, 8) for _ in range(5)])
        out.append(case(AREA, "sequential-resume", n, "evaluate", "json", inp, expect("sequential-resume", inp)))
    return out


# --- router ---------------------------------------------------------------------------------------


class Llm:
    def __init__(self, reply):
        self.reply, self.calls = reply, []

    async def chat(self, messages, config=None, auto_session=True, priority=None):
        self.calls.append({"messages": messages, "model": config.model, "temperature": config.temperature,
                           "max_tokens": config.max_tokens, "auto_session": auto_session, "priority": priority})
        if isinstance(self.reply, dict):
            raise RuntimeError(self.reply["raise"])
        from types import SimpleNamespace

        return SimpleNamespace(content=self.reply)

    async def chat_stream(self, messages, config=None):
        self.calls.append({"messages": messages, "model": config.model, "temperature": config.temperature,
                           "max_tokens": config.max_tokens, "stream": True})
        for c in self.chunks:
            from types import SimpleNamespace

            yield SimpleNamespace(content=c)


def condition(spec):
    if spec is None or isinstance(spec, str):
        return spec
    word = spec["contains"]
    return lambda text: word in text


def make_router(i):
    routes = [Route(agent_name=x["name"], description=x["description"], condition=condition(x["condition"]),
                    priority=x["priority"], dispatch_priority=x["dispatch"]) for x in i["routes"]]
    custom = (lambda text, rs: i["custom"]["returns"]) if i["custom"] is not None else None
    return RouterAgent(name="triage", routes=routes, fallback_agent_name=i["fallback"], instructions=i["instructions"],
                       custom_router=custom, model="router-model",
                       router_config=RouterConfig(routing_strategy=i["strategy"], routing_model=i["routing_model"],
                                                  routing_temperature=i["routing_temperature"],
                                                  routing_max_tokens=i["routing_max_tokens"]))


def router(i):
    llm = Llm(i["llm_reply"])
    agents = [BaseAgent(name=n, instructions="x") for n in i["registered"]]
    runner = Runner(i["replies"], i["trace"], agents, llm)
    ctx = RunContext(run_id="run-r", metadata={}) if i["context"] else None
    res = capture(lambda: make_router(i).execute(i["input"], runner, ctx))
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "calls": runner.calls, "llm": llm.calls, "priority": ctx.priority if ctx else None,
            "trace": trace_view(ctx.recorder) if ctx else None, "persisted": runner.persisted,
            "instructions": make_router(i).instructions}


def words(r, k):
    return " ".join(r.choice(ROUTER_WORDS) for _ in range(r.randint(0, k)))


def router_input(r):
    names = r.sample(["billing", "billing-agent", "tech", "support", "a", "none-agent"], r.randint(0, 4))
    routes = [{"name": n, "description": r.choice([words(r, 4), "Money, invoices, refunds, payments", "", "Tech."]),
               "condition": r.choice([None, None, r.choice(ROUTER_WORDS).lower(), {"contains": r.choice(ROUTER_WORDS)}]),
               "priority": r.randint(0, 3), "dispatch": r.randint(1, 10)} for n in names]
    llm_reply = r.choice([r.choice(names) if names else "none", "none", "", "  Billing-Agent.  ",
                          "billing agent", f"{names[0]} or none" if names else "x", {"raise": "llm down"},
                          words(r, 3)])
    return {"routes": routes, "strategy": r.choice(["rule_based", "llm", "hybrid", "hybrid", "unknown"]),
            "fallback": r.choice([None, "general"]), "instructions": r.choice(["", "Route it."]),
            "custom": r.choice([None, None, {"returns": None}, {"returns": r.choice(names or ["x"])}]),
            "routing_model": r.choice([None, "rm"]), "routing_temperature": r.choice([0.0, 0.3, None]),
            "routing_max_tokens": r.choice([None, 50]), "llm_reply": llm_reply,
            "registered": [n for n in names + ["general"] if r.random() < 0.8],
            "replies": [r.choice([rand_str(r, 8), None])], "trace": r.random() < 0.7,
            "context": r.random() < 0.9, "input": words(r, 6)}


def gen_router(r):
    return [case(AREA, "router", n, "evaluate", "json", inp, expect("router", inp))
            for n, inp in ((n, router_input(r)) for n in range(N))]


def router_resume(i):
    parent = DecisionTrace(run_id="parent", root_agent="triage", user_query=i["input"])
    llm = Llm(i["llm_reply"])
    agents = [BaseAgent(name=n, instructions="x") for n in i["registered"]]
    runner = Runner(i["replies"], True, agents, llm)
    ctx = RunContext(run_id="fork-r", metadata={})
    res = capture(lambda: make_router(i).resume_from(parent_trace=parent, from_step="s1", override=i["override"],
                                                     runner=runner, context=ctx))
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "calls": runner.calls, "trace": trace_view(ctx.recorder), "priority": ctx.priority}


def gen_router_resume(r):
    out = []
    for n in range(N):
        inp = router_input(r)
        inp["override"] = r.choice([None, {}, {"route": r.choice(["billing", "tech", "general", "zzz", ""])},
                                    {"replace_last_user": words(r, 4)}, {"route": "billing", "replace_last_user": ""}])
        out.append(case(AREA, "router-resume", n, "evaluate", "json", inp, expect("router-resume", inp)))
    return out


# --- smart-layer facade ---------------------------------------------------------------------------


def model_tier(i):
    from continuum.agent.smart_layer.types import ProductTier
    from continuum.config import settings

    forced = ProductTier(i["forced"]) if i["forced"] else None
    llm = Llm(i["fallback"])
    llm.chunks = i["chunks"]
    classifier_reply = i["classifier"]
    orig_chat = llm.chat

    async def chat(messages, config=None, auto_session=True, priority=None):
        if config.json_mode:  # the classifier call
            llm.calls.append({"classifier": True, "model": config.model, "temperature": config.temperature,
                              "max_tokens": config.max_tokens, "auto_session": auto_session})
            from types import SimpleNamespace

            return SimpleNamespace(content=classifier_reply)
        return await orig_chat(messages, config=config, auto_session=auto_session, priority=priority)

    llm.chat = chat
    agent = RouterAgent(name="tier", instructions=i["instructions"], model="m",
                        router_config=RouterConfig(routing_strategy="model_tier", **i["config"]))
    saved = settings.default_llm_model
    settings.default_llm_model = "default-model"
    try:
        if i["stream"]:
            async def go():
                out = []
                async for y in stream_model_tier_turn(agent, llm, user_text=i["text"], forced_tier=forced):
                    out.append({"kind": y.kind, "text": y.text,
                                "routing": {k: v for k, v in (y.routing or {}).items() if k != "timings_ms"}
                                if y.routing is not None else None})
                return out
        else:
            async def go():
                res = await run_model_tier_turn(agent, llm, user_text=i["text"], forced_tier=forced)
                return {"content": res.content, "routing": {k: v for k, v in res.routing.items() if k != "timings_ms"},
                        "timings": sorted(res.routing["timings_ms"])}
        res = capture(go)
    finally:
        settings.default_llm_model = saved
    return {**res, "llm": llm.calls}


def gen_model_tier(r):
    from continuum.agent.smart_layer.types import ProductTier

    out = []
    for n in range(N):
        cfg = {"tier_classifier": r.choice(["gpt_4o_mini", "light_only", "heavy_only", "gpt_4o_mini"]),
               "tier_classifier_heuristic_shortcut": r.random() < 0.5,
               "tier_force_completion_model": r.choice([None, "", "forced-model"]),
               "tier_balanced_model": r.choice([None, "bal"]), "tier_completion_max_tokens": r.choice([128, 900])}
        inp = {"config": cfg, "stream": r.random() < 0.5, "instructions": r.choice(["", "  Be brief. "]),
               "text": r.choice(["hi", "  prove the theorem rigorously  ", rand_str(r, 30), "legal contract review"]),
               "forced": r.choice([None, None, r.choice([t.value for t in ProductTier])]),
               "classifier": r.choice(['{"tier": "fast"}', '{"complexity": "complex"}', "nano", "", "???"]),
               "chunks": r.choice([[], ["", ""], ["Hel", "lo"], ["  "], [rand_str(r, 5)]]),
               "fallback": r.choice(["fb answer", "", {"raise": "fb down"}])}
        out.append(case(AREA, "model-tier", n, "evaluate", "json", inp, expect("model-tier", inp)))
    return out


# The Python runner (runners/python/test_conformance.py) uses these too.
ADAPTERS = {"forkable": forkable, "gate-settings": gate_settings, "quality-gate": quality_gate,
            "sequential": sequential, "sequential-resume": sequential_resume, "router": router,
            "router-resume": router_resume, "model-tier": model_tier}


def expect(name, inp):
    try:
        return ADAPTERS[name](inp)
    except Exception as e:  # noqa: BLE001 -- a raising case is a case
        return error(e)


def main() -> None:
    run({"forkable": gen_forkable, "gate-settings": gen_gate_settings, "quality-gate": gen_quality_gate,
         "sequential": gen_sequential, "sequential-resume": gen_sequential_resume, "router": gen_router,
         "router-resume": gen_router_resume, "model-tier": gen_model_tier}, OUT, AREA)


if __name__ == "__main__":
    main()
