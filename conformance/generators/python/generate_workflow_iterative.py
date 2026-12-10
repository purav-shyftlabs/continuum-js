"""Generate conformance/fixtures/workflow-iterative/*.json from the real LoopAgent, ReflectionAgent
and SupervisedSequentialAgent (02-WP6; spec 02 sections 3.2, 3.6, 3.7, 3.11).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_workflow_iterative.py

verdicts            is_pass_verdict, the loop's COMPLETE check and the supervisor SCORE/FEEDBACK parse
                    over generated replies (markdown noise, Unicode, case, numbers)
regex               re.search of Python-syntax patterns (the loop's OUTPUT_MATCH) and str.splitlines()
loop                LoopAgent.execute (every termination type, System One with fallbacks, ERROR
                    replies): result, sub-run inputs, LLM calls, classifier states, turn, trace
loop-resume         LoopAgent.resume_from a step of a recorded loop, with overrides
reflection          ReflectionAgent.execute (critic replies, System One gate, ERROR replies)
reflection-resume   ReflectionAgent.resume_from
supervised          SupervisedSequentialAgent.execute (scores, retries, fail strategies, System One)
supervised-resume   SupervisedSequentialAgent.resume_from
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import patch

from _common import FIXTURES, case, error, run
from generate_pycompat import rand_str
from generate_workflow import Runner, Scripted, capture, response_view, trace_view

from continuum.agent.base import BaseAgent
from continuum.agent.config import ReflectionConfig
from continuum.agent.types import AgentResponse, FailStrategy, ResponseStatus, TerminationConfig, TokenUsage
from continuum.agent.workflow.loop import LoopAgent
from continuum.agent.workflow.reflection import ReflectionAgent, is_pass_verdict
from continuum.agent.workflow.supervised import SupervisedConfig, SupervisedSequentialAgent

OUT = FIXTURES
N = 40
AREA = "workflow-iterative"
NAMES = ["writer", "reviewer", "a", "b-2", "c_3", "researcher"]
NOISE = ["", "**", "> ", "- ", "  \n ", "# ", "`", "_", " ", "﻿", "　*"]
WORDS = ["PASS", "Pass.", "pass", "PASSED", "Passable", "PASS_x", "PASSé", "PASS1", "PASS-ok", "COMPLETE",
         "Complete.", "COMPLETED", "INCOMPLETE", "NOT COMPLETE", "COMPLETEé", "complete!", "CONTINUE",
         "NEEDS IMPROVEMENT: x", "", "ſ", "PAſS", "ı"]


class IterRunner(Runner):
    """generate_workflow.Runner plus two scripted reply kinds: an ERROR response and tool calls."""

    async def run(self, agent, input, context=None):  # noqa: A002
        n = len(self.calls)
        reply = self.replies[n] if n < len(self.replies) else None
        if isinstance(reply, dict) and ("error" in reply or "tool" in reply):
            self.calls.append({"agent": agent.name, "input": input,
                               "pipeline_context": (context.metadata or {}).get("pipeline_context") if context else None,
                               "suppress": context.suppress_session_log if context else None})
            if "error" in reply:
                return AgentResponse(content=reply["content"], agent_name=agent.name, status=ResponseStatus.ERROR,
                                     error=reply["error"], turn_count=0)
            return AgentResponse(content=reply["content"], agent_name=agent.name, turn_count=1,
                                 tool_calls=[{"id": "t", "function": tool_function(reply["tool"])}])
        return await super().run(agent, input, context)


def tool_function(tool):
    """A tool call's `function`: None stays None, "" has no name, any other name is the name."""
    if tool is None:
        return None
    return {"arguments": "{}"} if tool == "" else {"name": tool, "arguments": "{}"}


class SeqLlm:
    """An LLM answering from a script; {"raise": m} raises, {"content", "usage"} carries usage."""

    def __init__(self, replies):
        self.replies, self.calls = list(replies), []

    async def chat(self, messages, config=None, auto_session=True, priority=None):
        self.calls.append({"messages": messages, "model": config.model, "temperature": config.temperature,
                           "max_tokens": config.max_tokens, "auto_session": auto_session})
        n = len(self.calls) - 1
        reply = self.replies[n] if n < len(self.replies) else "PASS"
        if isinstance(reply, dict) and "raise" in reply:
            raise RuntimeError(reply["raise"])
        if isinstance(reply, dict):
            p, c, t = reply["usage"]
            return SimpleNamespace(content=reply["content"],
                                   usage=SimpleNamespace(prompt_tokens=p, completion_tokens=c, total_tokens=t))
        return SimpleNamespace(content=reply, usage=None)


class Env:
    """Container (LLM client, System One backend) and settings for one case; restored on exit."""

    def __init__(self, i, llm):
        self.i, self.llm = i, llm

    def __enter__(self):
        from continuum.config import settings
        from continuum.core.container import get_container, reset_container
        from continuum.system_one.registry import clear_classifier_cache

        settings.system_one_backend = None
        settings.system_one_disabled = self.i.get("disabled", False)
        reset_container()
        clear_classifier_cache()
        self.backend = Scripted(self.i.get("p"))
        if self.i.get("s1"):
            get_container().set_system_one_classifier(self.backend)
        get_container().set_llm_client(self.llm)
        return self

    def __exit__(self, *exc):
        from continuum.config import settings
        from continuum.core.container import reset_container
        from continuum.system_one.registry import clear_classifier_cache

        settings.system_one_disabled = False
        reset_container()
        clear_classifier_cache()


def worker(name, i):
    return BaseAgent(name=name, instructions="x", model=i.get("model", "worker-model"),
                     temperature=i.get("temperature", 0.7))


def outcome(res, runner, llm, env, ctx, extra=None):
    if "value" in res:
        res["value"] = response_view(res["value"])
    return {**res, "calls": runner.calls, "llm": llm.calls, "turns": runner.turns, "persisted": runner.persisted,
            "trace": trace_view(ctx.recorder), "states": env.backend.states, "suppress": ctx.suppress_session_log,
            **(extra or {})}


# --- verdicts -------------------------------------------------------------------------------------


def verdicts(i):
    from continuum.agent.types import AgentResponse as R

    loop = LoopAgent(name="l", agent=BaseAgent(name="w", instructions="x"))
    sup = SupervisedSequentialAgent(name="s", agents=[BaseAgent(name="w", instructions="x")])
    out = []
    for reply in i["replies"]:
        done = asyncio.run(loop._llm_termination_check(R(content="x"), [], SeqLlm([reply])))
        score, feedback, _ = asyncio.run(sup._score_output(step_num=1, agent_name="w", original_input="t",
                                                           output="o", llm_client=SeqLlm([reply])))
        out.append({"pass": is_pass_verdict(reply), "complete": done, "score": score, "feedback": feedback})
    return out


def score_reply(r):
    num = r.choice(["0.8", ".5", "1.5", "0", "high", "7", "0.75 (good)", "1e-3", "00.90", "1."])
    name = r.choice(["SCORE", "Score", "score", "**SCORE:**", "**Score**", "Scoreboard", "SCORES", "ſcore"])
    sep = r.choice([":", " =", ":", "", " :"])
    fb = r.choice(["FEEDBACK: ok", "**Feedback**: fine ", "feedback = good", "Feedback:", "FEEDBACK: " + rand_str(r, 8)])
    lines = [r.choice(NOISE[:6]) + f"{name}{sep} {num}", fb]
    if r.random() < 0.3:
        lines.insert(0, "Here is my evaluation.")
    if r.random() < 0.3:
        lines.append(r.choice(["SCORE: 0.1", "FEEDBACK: later", "Score: 0.2\nfeedback: last"]))
    return r.choice(["\n", "\r\n", " ", "\x1c", "\v"]).join(lines)


def gen_verdicts(r):
    out = []
    for n in range(N):
        replies = [r.choice(NOISE) + r.choice(WORDS) + r.choice(["", " - all", ".", "\n", rand_str(r, 4)])
                   for _ in range(4)] + [score_reply(r) for _ in range(3)]
        inp = {"replies": replies}
        out.append(case(AREA, "verdicts", n, "evaluate", "json", inp, expect("verdicts", inp)))
    return out


# --- Python regex and splitlines (the loop's OUTPUT_MATCH pattern, the supervisor's line split) ----

SEARCH_PATTERNS = [
    r"\w+", r"^\d+$", r"\bok\b", r"(?i)Ok", r"(?m)^b$", r"(?s)a.b", r"a.b", r"x$", r"\Ax", r"x\Z", r"\s+",
    r"[\w-]+@", r"(?P<n>o)(?P=n)", r"(?x) o  k  # comment", r"[^\d\s]", r"\B\w", r"[]a]", r"\-", r"é\b",
    r"\d{2,}", r"(?i)stop|done", r"\W", r"\D\S",
    # Literal braces and brackets, and Python-only quantifier shapes ({,n}, {} and an unclosed { are literal).
    '{"status": "done"}', r"done]", r"\[DONE]", r"x}", r"x}+", r"a{,2}b", r"a{}", r"a{1,", r"o{2}", r"o{1,}",
]


def regex(i):
    import re

    return {"search": [[bool(re.search(p, s)) for s in i["subjects"]] for p in i["patterns"]],
            "splitlines": [s.splitlines() for s in i["subjects"]]}


def gen_regex(r):
    out = []
    for n in range(N):
        subjects = [r.choice(["ok", "OK\n", "a\nb", "x\n", "x", "a-b@", "é", "é1", "٣٤", "  ", "\u3000", "oo", "\ufeff",
                              "aéb", "stop", "Done", "_", "\x1c", "a\r\nb\u2028c\x85",
                              '{"status": "done"}', "[DONE]", "x}}", "ab", "aab", "a{}", "a{1,"]) + rand_str(r, 4) * r.randint(0, 1)
                    for _ in range(6)]
        patterns = r.sample(SEARCH_PATTERNS, 6)
        subjects.append(r.choice(patterns))  # a literal pattern (braces, brackets) matches its own text
        inp = {"patterns": patterns, "subjects": subjects}
        out.append(case(AREA, "regex", n, "evaluate", "json", inp, expect("regex", inp)))
    return out


# --- loop -----------------------------------------------------------------------------------------


def make_loop(i):
    t = i["termination"]
    cond = None
    if t.get("contains") is not None:
        word = t["contains"]

        def cond(output, history):
            return word in (output or "") or len(history) >= 3

    term = TerminationConfig(type=t["type"], max_iterations=t["max_iterations"], tool_name=t["tool_name"],
                             pattern=t["pattern"], condition=cond, decision_max_tokens=t["decision_max_tokens"],
                             decision_temperature=t["decision_temperature"],
                             system_one_threshold=t["system_one_threshold"])
    if t["decision_prompt"] is not None:
        term.decision_prompt = t["decision_prompt"]
    return LoopAgent(name="loop", agent=worker(i["agent"], i), termination=term,
                     memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None)


def loop(i):
    llm = SeqLlm(i["llm_replies"])
    runner = IterRunner(i["replies"], i["trace"])
    ctx = _ctx(i)
    with Env(i, llm) as env:
        agent = None
        try:
            agent = make_loop(i)
        except Exception as e:  # noqa: BLE001 -- construction errors are cases too
            return {"error": error(e)}
        res = capture(lambda: agent.execute(i["input"], runner, ctx, llm_client=llm if i["pass_llm"] else None))
        return outcome(res, runner, llm, env, ctx, {"hist": agent.agent.config.session_history_turns})


def _ctx(i):
    from continuum.agent.types import RunContext

    return RunContext(run_id="run-1", session_id=i.get("session_id"), metadata={})


# Documented divergences left out: a malformed pattern raises with JS's message (Python: re.error),
# and a supervisor score in non-ASCII digits is not read (spec 02 section 3.11).
PATTERNS = ["STOP", r"(?P<w>DONE)", r"(?i)done\b", r"\d+$", r"a\-b", r"^x", r"(?x) d o n e  # c", r"\bok\b",
            r"(?P<q>o)(?P=q)", r"\Aok\Z", "ok", None, "", r"[\w]+é$", r"(?s)a.b",
            '{"status": "done"}', r"\[DONE]", r"o{,2}k", r"x}"]


def loop_reply(r, ttype=None):
    if ttype == "tool_call" and r.random() < 0.8:  # tool-call shapes reach the TOOL_CALL check often
        return {"tool": r.choice(["finish", "search", None, ""]), "content": "t"}
    return r.choice([rand_str(r, 10), "", None, "DONE", "ok", "done 42", "stop STOP", "a-b\n", "ok\n",
                     "oo ok", {"raise": rand_str(r, 5)}, {"error": "breaker open", "content": "prose"},
                     {"error": "", "content": None}, {"tool": r.choice(["finish", "search", None, ""]), "content": "t"},
                     "a\nb", "é é", "x" * 600, '{"status": "done"}', "[DONE] x}"])


def loop_input(r):
    ttype = r.choice(["llm_decision", "tool_call", "output_match", "custom", "system_one_classifier"])
    s1 = ttype == "system_one_classifier" or r.random() < 0.2
    return {
        "agent": r.choice(NAMES), "model": r.choice(["worker-model", "m2"]), "temperature": r.choice([0.7, None, 0.2]),
        "termination": {"type": ttype, "max_iterations": r.randint(0, 4), "tool_name": r.choice(["finish", None]),
                        "pattern": r.choice(PATTERNS), "contains": r.choice([None, "DONE", "ok"]) if ttype == "custom" else None,
                        "decision_prompt": r.choice([None, "Grade it.", rand_str(r, 8)]),
                        "decision_max_tokens": r.choice([None, 32]), "decision_temperature": r.choice([0.1, None, 0.5]),
                        "system_one_threshold": r.choice([0.5, 0.9, 1.0])},
        "replies": [loop_reply(r, ttype) for _ in range(5)],
        "llm_replies": [r.choice(["COMPLETE", "CONTINUE", "INCOMPLETE", "**Complete**", "", None, {"raise": "x"}])
                        for _ in range(5)],
        "pass_llm": r.random() < 0.8, "s1": s1, "p": r.choice([None, 0.2, 0.6, 0.95]), "disabled": r.random() < 0.2,
        "input": rand_str(r, 15), "session_id": r.choice([None, "", "sess-1"]), "trace": r.random() < 0.7,
        "memory": r.random() < 0.3,
    }


def gen_loop(r):
    return [case(AREA, "loop", n, "evaluate", "json", inp, expect("loop", inp))
            for n, inp in ((n, loop_input(r)) for n in range(N))]


# --- resume (shared) ------------------------------------------------------------------------------


def resume(i, build, execute_kwargs):
    from continuum.agent.types import RunContext

    llm = SeqLlm(i["llm_replies"])
    with Env(i, llm) as env:
        parent_runner = IterRunner(i["replies"], True)
        pctx = RunContext(run_id="parent", metadata={})
        try:
            asyncio.run(build(i).execute(i["input"], parent_runner, pctx, **execute_kwargs(llm)))
        except Exception:  # noqa: BLE001,S110 -- a failed parent still has a trace to fork from
            pass
        parent = pctx.recorder.build_trace(final_response="done")
        ids = [s.step_id for s in parent.steps]
        from_step = ids[i["pick"] % len(ids)] if ids and i["pick"] >= 0 else "s999"
        llm.calls.clear()
        env.backend.states.clear()
        runner = IterRunner(i["resume_replies"], True)
        ctx = RunContext(run_id="fork-1", metadata={})
        agent = build(i)
        res = capture(lambda: agent.resume_from(parent_trace=parent, from_step=from_step, override=i["override"],
                                                runner=runner, context=ctx))
        return outcome(res, runner, llm, env, ctx, {"from_step": from_step})


def resume_fields(r):
    return {"pick": r.choice([-1, 0, 1, 2, 3, 4, 5, 7]),
            "override": r.choice([None, {}, {"replace_last_user": rand_str(r, 8)}, {"system": "S"}]),
            "resume_replies": [r.choice([rand_str(r, 8), "DONE", "ok", None]) for _ in range(5)]}


def gen_loop_resume(r):
    out = []
    for n in range(N):
        inp = loop_input(r)
        inp["replies"] = [x if not isinstance(x, dict) else "ok" for x in inp["replies"]]
        inp["termination"]["max_iterations"] = r.randint(1, 4)
        inp.update(resume_fields(r))
        out.append(case(AREA, "loop-resume", n, "evaluate", "json", inp, expect("loop-resume", inp)))
    return out


# --- reflection -----------------------------------------------------------------------------------


def make_reflection(i):
    cfg = ReflectionConfig(max_reflections=i["max_reflections"], reflection_model=i["reflection_model"],
                           reflection_temperature=i["reflection_temperature"],
                           reflection_max_tokens=i["reflection_max_tokens"], verdict_mode=i["verdict_mode"],
                           system_one_pass_threshold=i["threshold"])
    if i["critique_prompt"] is not None:
        cfg.critique_prompt = i["critique_prompt"]
    return ReflectionAgent(name="reflector", agent=worker(i["agent"], i), reflection_config=cfg,
                           memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None)


def reflection(i):
    llm = SeqLlm(i["llm_replies"])
    runner = IterRunner(i["replies"], i["trace"])
    ctx = _ctx(i)
    with Env(i, llm) as env:
        try:
            agent = make_reflection(i)
        except Exception as e:  # noqa: BLE001
            return {"error": error(e)}
        res = capture(lambda: agent.execute(i["input"], runner, ctx, llm_client=llm if i["pass_llm"] else None))
        return outcome(res, runner, llm, env, ctx, {"hist": agent.agent.config.session_history_turns})


def critic_reply(r):
    return r.choice(["PASS", "**PASS**", "NEEDS IMPROVEMENT: " + rand_str(r, 8), "Passable", "", "  \n", None,
                     {"raise": "down"}, {"content": "NEEDS IMPROVEMENT: more", "usage": [7, 3, 10]},
                     {"content": "PASS", "usage": [5, 1, 6]}])


def reflection_input(r):
    mode = r.choice(["llm", "llm", "system_one_classifier"])
    return {
        "agent": r.choice(NAMES), "model": r.choice(["worker-model", "m2"]), "temperature": r.choice([0.7, None, 0.2]),
        "max_reflections": r.randint(0, 3), "reflection_model": r.choice([None, "critic-model"]),
        "reflection_temperature": r.choice([None, 0.9]), "reflection_max_tokens": r.choice([None, 400]),
        "verdict_mode": mode, "threshold": r.choice([0.9, 0.5]),
        "critique_prompt": r.choice([None, None, "Reply PASS if it names the capital.", ""]),
        "replies": [r.choice([rand_str(r, 10), "", None, "draft", {"error": "breaker", "content": "prose"},
                              {"raise": "worker down"}]) for _ in range(5)],
        "llm_replies": [critic_reply(r) for _ in range(5)], "pass_llm": r.random() < 0.8,
        "s1": mode == "system_one_classifier" or r.random() < 0.2, "p": r.choice([None, 0.2, 0.6, 0.95]),
        "disabled": r.random() < 0.2, "input": rand_str(r, 15), "session_id": r.choice([None, "", "sess-1"]),
        "trace": r.random() < 0.7, "memory": r.random() < 0.3,
    }


def gen_reflection(r):
    return [case(AREA, "reflection", n, "evaluate", "json", inp, expect("reflection", inp))
            for n, inp in ((n, reflection_input(r)) for n in range(N))]


def gen_reflection_resume(r):
    out = []
    for n in range(N):
        inp = reflection_input(r)
        inp["replies"] = [x if not isinstance(x, dict) else "draft" for x in inp["replies"]]
        inp.update(resume_fields(r))
        out.append(case(AREA, "reflection-resume", n, "evaluate", "json", inp, expect("reflection-resume", inp)))
    return out


# --- supervised -----------------------------------------------------------------------------------


def make_supervised(i):
    cfg = SupervisedConfig(quality_threshold=i["quality_threshold"], max_retries=i["max_retries"],
                           supervisor_model=i["supervisor_model"], supervisor_temperature=i["supervisor_temperature"],
                           supervisor_max_tokens=i["supervisor_max_tokens"], pass_full_history=i["full"],
                           fail_strategy=FailStrategy(i["fail"]), pipeline_context_max_chars=i["max_chars"],
                           verdict_mode=i["verdict_mode"], system_one_pass_threshold=i["threshold"])
    return SupervisedSequentialAgent(name="sup", agents=[worker(a, i) for a in i["agents"]], supervised_config=cfg,
                                     model="sup-model",
                                     memory_agent=BaseAgent(name="mem", instructions="x") if i["memory"] else None)


def supervised(i):
    llm = SeqLlm(i["llm_replies"])
    runner = IterRunner(i["replies"], i["trace"])
    ctx = _ctx(i)
    with Env(i, llm) as env:
        try:
            agent = make_supervised(i)
        except Exception as e:  # noqa: BLE001
            return {"error": error(e)}
        with patch.object(SupervisedSequentialAgent, "_get_llm", return_value=llm if i["has_llm"] else None):
            res = capture(lambda: agent.execute(i["input"], runner, ctx))
        return outcome(res, runner, llm, env, ctx, {"metadata": ctx.metadata})


def supervisor_reply(r):
    return r.choice(["SCORE: 0.9\nFEEDBACK: good", "SCORE: 0.3\nFEEDBACK: " + rand_str(r, 6), "Score: 0.7",
                     "SCORE: 0\nFEEDBACK: bad", "no score", "", {"raise": "down"},
                     {"content": "**Score**: 0.5\nfeedback: thin", "usage": [4, 2, 6]}, score_reply(r)])


def supervised_input(r):
    n = r.randint(1, 3)
    mode = r.choice(["llm", "llm", "system_one_classifier"])
    return {
        "agents": [r.choice(NAMES) for _ in range(n)], "model": "worker-model", "temperature": 0.7,
        "quality_threshold": r.choice([0.7, 0.5, 1.0, 0.0]), "max_retries": r.randint(0, 2),
        "supervisor_model": r.choice([None, "judge"]), "supervisor_temperature": r.choice([0.1, None]),
        "supervisor_max_tokens": r.choice([None, 500]), "full": r.random() < 0.3,
        "fail": r.choice(["fail_fast", "continue", "require_all"]), "max_chars": r.choice([None, 0, 3, 300]),
        "verdict_mode": mode, "threshold": r.choice([0.9, 0.5]),
        "replies": [r.choice([rand_str(r, 12), "", None, "out " + rand_str(r, 20), {"raise": rand_str(r, 5)},
                              {"error": "breaker", "content": "prose"}]) for _ in range(9)],
        "llm_replies": [supervisor_reply(r) for _ in range(9)], "has_llm": r.random() < 0.85,
        "s1": mode == "system_one_classifier" or r.random() < 0.2, "p": r.choice([None, 0.2, 0.95]),
        "disabled": r.random() < 0.2, "input": rand_str(r, 15), "session_id": r.choice([None, "", "sess-1"]),
        "trace": r.random() < 0.7, "memory": r.random() < 0.3,
    }


def gen_supervised(r):
    return [case(AREA, "supervised", n, "evaluate", "json", inp, expect("supervised", inp))
            for n, inp in ((n, supervised_input(r)) for n in range(N))]


def supervised_resume(i):
    return resume(i, make_supervised, lambda llm: {})  # the supervisor LLM comes from the container


def gen_supervised_resume(r):
    out = []
    for n in range(N):
        inp = supervised_input(r)
        inp["replies"] = [x if not isinstance(x, dict) else "ok" for x in inp["replies"]]
        inp["fail"] = "continue"
        inp.update(resume_fields(r))
        out.append(case(AREA, "supervised-resume", n, "evaluate", "json", inp, expect("supervised-resume", inp)))
    return out


# The Python runner (runners/python/test_conformance.py) uses these too.
ADAPTERS = {
    "verdicts": verdicts, "regex": regex, "loop": loop, "loop-resume": lambda i: resume(i, make_loop, lambda llm: {"llm_client": llm}),
    "reflection": reflection,
    "reflection-resume": lambda i: resume(i, make_reflection, lambda llm: {"llm_client": llm}),
    "supervised": supervised, "supervised-resume": supervised_resume,
}


def expect(name, inp):
    try:
        return ADAPTERS[name](inp)
    except Exception as e:  # noqa: BLE001 -- a raising case is a case
        return error(e)


def main() -> None:
    run({"verdicts": gen_verdicts, "regex": gen_regex, "loop": gen_loop, "loop-resume": gen_loop_resume, "reflection": gen_reflection,
         "reflection-resume": gen_reflection_resume, "supervised": gen_supervised,
         "supervised-resume": gen_supervised_resume}, OUT, AREA)


if __name__ == "__main__":
    main()
