"""Generate conformance/fixtures/trace/*.json from the real continuum.agent.trace (spec 08 section 4.3.2).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_trace.py
"""

from __future__ import annotations

import datetime as dt
import json

from _common import FIXTURES, case, error, rand_iso, run
from generate_pycompat import rand_key, rand_str, rand_value

from continuum.agent.trace.diff import diff_traces
from continuum.agent.trace.recorder import TraceRecorder
from continuum.agent.trace.fork import apply_override
from continuum.agent.trace.store import RedisTraceStore
from continuum.agent.trace.types import DecisionStep, DecisionTrace, StepKind

OUT = FIXTURES
N = 60
AGENTS = ["triage", "refund-officer", "fraud-review", "研究員", "agent ü"]
OPTIONAL_STEP_FIELDS = ["turn", "parent_id", "agent_stack", "input", "decision", "rationale", "output",
                        "prompt_tokens", "completion_tokens", "total_tokens", "latency_ms", "status", "error",
                        "span_id", "messages_snapshot", "data_labels"]


def rand_step(r, i: int, ids: list[str]) -> dict:
    step_id = f"step-{i}-{rand_str(r, 4)}"
    ids.append(step_id)
    pt, ct = r.randint(0, 5000), r.randint(0, 5000)
    s = {
        "step_id": step_id,
        "kind": r.choice(list(StepKind)).value,
        "agent_name": r.choice(AGENTS + [""]),
        "turn": r.randint(0, 12),
        "parent_id": r.choice([None] + ids[:-1]) if len(ids) > 1 else None,
        "agent_stack": r.sample(AGENTS, r.randint(0, 3)),
        "input": rand_value(r),
        "decision": r.choice([None, rand_str(r, 10), {"tool": rand_str(r, 6), "args": rand_value(r, 2)}]),
        "rationale": r.choice([None, rand_str(r, 40)]),
        "output": rand_value(r),
        "prompt_tokens": pt,
        "completion_tokens": ct,
        "total_tokens": pt + ct,
        "latency_ms": r.randint(0, 60000),
        "status": r.choice(["ok", "ok", "error"]),
        "error": None,
        "span_id": r.choice([None, "%016x" % r.getrandbits(64)]),
        "started_at": rand_iso(r),
        "messages_snapshot": r.choice([None, [{"role": "user", "content": rand_str(r, 20)}]]),
        "data_labels": sorted(r.sample(["pii", "finance", "health", "secret"], r.randint(0, 2))),
    }
    if s["status"] == "error":
        s["error"] = rand_str(r, 20)
    for k in OPTIONAL_STEP_FIELDS:  # omitted fields take their dataclass defaults
        if r.random() < 0.15:
            del s[k]
    return s


def rand_trace(r) -> dict:
    ids: list[str] = []
    t = {
        "run_id": "run-" + "%032x" % r.getrandbits(128),
        "root_agent": r.choice(AGENTS),
        "schema_version": 2,
        "user_query": r.choice(["", rand_str(r, 40)]),
        "final_response": r.choice(["", rand_str(r, 40)]),
        "status": r.choice(["success", "error", "partial", "max_turns"]),
        "handoff_chain": r.sample(AGENTS, r.randint(0, 3)),
        "created_at": rand_iso(r),
        "completed_at": r.choice([None, rand_iso(r)]),
        "parent_run_id": None,
        "forked_from_step": None,
        "edit": None,
        "steps": [rand_step(r, i, ids) for i in range(r.randint(0, 6))],
    }
    if ids and r.random() < 0.2:
        t["parent_run_id"] = "run-" + rand_str(r, 8)
        t["forked_from_step"] = r.choice(ids)
        t["edit"] = {rand_key(r): rand_value(r, 1)}
    return t


def gen_v2(r):
    out = []
    for i in range(N):
        t = rand_trace(r)
        expected = json.dumps(DecisionTrace.from_dict(t).to_dict())
        out.append(case("trace", "decision-trace-v2", i, "roundtrip", "bytes", t, expected,
                        "from_dict then json.dumps(to_dict()), the stored Redis value (metrics derived)"))
    return out


def gen_redacted(r):
    out = []
    for i in range(N // 2):
        t, policy = rand_trace(r), r.choice([None, "", "pii-deny", "política ü"])
        expected = json.dumps(DecisionTrace.from_dict(t).redacted_copy(policy).to_dict())
        out.append(case("trace", "redacted", i, "derive", "bytes", {"trace": t, "policy_name": policy}, expected,
                        "redacted_copy(policy_name): content blanked with redaction_marker, skeleton kept"))
    return out


def gen_diff(r):
    out = []
    for i in range(N // 2):
        a = rand_trace(r)
        b = json.loads(json.dumps(a)) if r.random() < 0.5 else rand_trace(r)
        for s in b["steps"]:
            if r.random() < 0.3:
                s["output"] = rand_value(r)
        if r.random() < 0.3:
            b["final_response"] = rand_str(r, 20)
        expected = diff_traces(DecisionTrace.from_dict(a), DecisionTrace.from_dict(b))
        out.append(case("trace", "diff", i, "derive", "json-ordered", {"a": a, "b": b}, expected))
    return out


def gen_keys(r):
    out = []
    for i in range(20):
        run_id = r.choice(["run-" + "%032x" % r.getrandbits(128), rand_str(r, 12)])
        prefix = r.choice([None, "orchestrator:trace", "app:" + rand_str(r, 5)])
        store = RedisTraceStore(client=object()) if prefix is None else RedisTraceStore(client=object(), prefix=prefix)
        out.append(case("trace", "keys", i, "derive", "json-ordered", {"run_id": run_id, "prefix": prefix},
                        {"key": store._key(run_id), "ttl_seconds": store._ttl},
                        "STRING key written with SETEX; prefix null means the default"))
    return out


def rand_messages(r) -> list[dict]:
    msgs = []
    for _ in range(r.randint(0, 6)):
        role = r.choice(["system", "user", "assistant", "tool"])
        m = {"role": role, "content": r.choice([rand_str(r, 20), None, rand_value(r, 1)])}
        if role == "tool":
            m["tool_call_id"] = r.choice(["call-1", "call-2", rand_str(r, 6)])
        msgs.append(m)
    return msgs


def rand_override(r):
    if r.random() < 0.1:
        return r.choice([None, {}])
    o = {}
    if r.random() < 0.5:
        o["system"] = rand_str(r, 20)
    if r.random() < 0.5:
        o["set_tool_result"] = {"tool_call_id": r.choice(["call-1", "call-2", None]), "content": rand_value(r, 1)}
    if r.random() < 0.5:
        o["replace_last_user"] = rand_str(r, 20)
    if r.random() < 0.5:
        o["append"] = {"role": r.choice(["user", "assistant"]), "content": rand_str(r, 20)}
    return o


def gen_override(r):
    out = []
    for i in range(N):
        inp = {"messages": rand_messages(r), "override": rand_override(r)}
        expected = apply_override(inp["messages"], inp["override"])
        out.append(case("trace", "override", i, "derive", "json-ordered", inp, expected,
                        "fork.apply_override: system, set_tool_result, replace_last_user, append, in that order"))
    return out


def rand_iso_variant(r) -> str:
    """Other forms fromisoformat reads: date only, short times, 1-9 fraction digits, short offsets."""
    d = dt.datetime.fromisoformat(rand_iso(r).replace("Z", "+00:00"))
    date = d.strftime("%Y-%m-%d")
    roll = r.random()
    if roll < 0.2:
        return date
    sep = r.choice("T ")
    time = r.choice([d.strftime("%H"), d.strftime("%H:%M"), d.strftime("%H:%M:%S"),
                     d.strftime("%H:%M:%S") + r.choice(".,") + str(r.getrandbits(30))[: r.randint(1, 9)]])
    off = r.choice(["", "Z", "+05", "-0830", "+05:30", "-00:00", "+05:30:15", "-11:59:59"])
    return date + sep + time + off


INVALID_ISO = ["", "x", "2021-1-1", "2020-13-01", "2020-00-10", "2020-02-30T00:00:00", "2019-02-29",
               "2020-01-01T24:00:00", "2020-01-01T10:60:00", "2020-01-01T10:20:61", "0000-01-01",
               "2020-01-01T", "2020-01-01T10:20:30+5", "2020-01-01T10:20:30."]


def gen_isoformat(r):
    out = []
    inputs = [rand_iso(r) for _ in range(30)] + [rand_iso_variant(r) for _ in range(30)] + INVALID_ISO
    for i, s in enumerate(inputs):
        try:
            expected = dt.datetime.fromisoformat(s).isoformat()
        except ValueError as e:
            expected = error(e)
        out.append(case("trace", "isoformat", i, "roundtrip", "bytes", {"value": s}, expected,
                        "datetime.fromisoformat(value).isoformat(): how started_at/created_at re-serialise"))
    return out


TRACE_KEYS = ["run_id", "root_agent", "schema_version", "user_query", "final_response", "status", "handoff_chain",
              "created_at", "completed_at", "parent_run_id", "forked_from_step", "edit", "steps"]
STEP_KEYS = ["step_id", "kind", "agent_name"] + OPTIONAL_STEP_FIELDS + ["started_at"]


def broken_trace(r) -> dict:
    t = rand_trace(r)
    while not t["steps"]:
        t = rand_trace(r)
    s = r.choice(t["steps"])
    roll = r.random()
    if roll < 0.2:
        s["kind"] = r.choice(["LLM_CALL", "", "tool", rand_str(r, 8)])
    elif roll < 0.35:
        s["started_at"] = r.choice(INVALID_ISO)
    elif roll < 0.55:
        s[r.choice(["stepId", "agentName", "metrics", rand_key(r) + "_x"])] = rand_value(r, 2)
    elif roll < 0.75:
        for k in r.sample(["step_id", "kind", "agent_name"], r.randint(1, 3)):
            del s[k]
    elif roll < 0.9:
        t[r.choice(["runId", "createdAt", "extra", rand_key(r) + "_y"])] = rand_value(r, 2)
    else:
        for k in r.sample(["run_id", "root_agent"], r.randint(1, 2)):
            del t[k]
    return t


def gen_from_dict_errors(r):
    out = []
    for i in range(N // 2):
        t = broken_trace(r)
        try:
            expected = json.dumps(DecisionTrace.from_dict(t).to_dict())
        except (TypeError, ValueError) as e:
            expected = error(e)
        out.append(case("trace", "from-dict-errors", i, "roundtrip", "bytes", t, expected,
                        "from_dict: unknown keys / missing required raise TypeError, bad kind or date ValueError"))
    return out


RECORDERS = ["record", "record_llm_call", "record_reasoning", "record_tool_call", "record_handoff",
             "record_memory_write", "record_guardrail", "record_workflow_step"]
LABELS = ["pii", "finance", "\U0001f600", "\uff21", "z", "a"]


def maybe(r, kw: dict, key: str, value) -> None:
    if r.random() < 0.5:
        kw[key] = value


def rand_position(r, kw: dict, turn: bool = True) -> None:
    if turn:
        maybe(r, kw, "turn", r.randint(0, 5))
    maybe(r, kw, "parent_id", r.choice([None, "s1", "s2", "s3", "zz"]))
    maybe(r, kw, "agent_stack", r.choice([None, [], r.sample(AGENTS, r.randint(1, 3))]))


def rand_op(r) -> dict:
    op = r.choice(RECORDERS)
    agent = r.choice(AGENTS)
    kw: dict = {}
    if op == "record":
        args = [r.choice(list(StepKind)).value, agent]
        rand_position(r, kw)
        for k in ["input", "decision", "output"]:
            maybe(r, kw, k, rand_value(r, 2))
        maybe(r, kw, "rationale", r.choice([None, rand_str(r, 20)]))
        for k in ["prompt_tokens", "completion_tokens", "total_tokens", "latency_ms"]:
            maybe(r, kw, k, r.randint(0, 999))
        maybe(r, kw, "status", r.choice(["ok", "error"]))
        maybe(r, kw, "error", r.choice([None, rand_str(r, 10)]))
        maybe(r, kw, "messages_snapshot", r.choice([None, [{"role": "user", "content": rand_str(r, 10)}]]))
        maybe(r, kw, "data_labels", r.choices(LABELS, k=r.randint(0, 4)))
    elif op == "record_llm_call":
        args = [agent, r.randint(0, 5)]
        rand_position(r, kw, turn=False)
        maybe(r, kw, "output", rand_str(r, 20))
        for k in ["prompt_tokens", "completion_tokens", "total_tokens", "latency_ms"]:
            maybe(r, kw, k, r.randint(0, 999))
        maybe(r, kw, "decision", r.choice([None, "tool_call", {"a": 1}]))
        maybe(r, kw, "messages_snapshot", [{"role": "user", "content": rand_str(r, 10)}])
        maybe(r, kw, "data_labels", r.choices(LABELS, k=r.randint(0, 4)))
    elif op == "record_reasoning":
        args = [agent, r.randint(0, 5), rand_str(r, 30)]
        rand_position(r, kw, turn=False)
    elif op == "record_tool_call":
        args = [agent, r.randint(0, 5), rand_str(r, 8), rand_value(r, 2), rand_value(r, 2)]
        rand_position(r, kw, turn=False)
        maybe(r, kw, "latency_ms", r.randint(0, 999))
        maybe(r, kw, "status", r.choice(["ok", "error"]))
        maybe(r, kw, "error", r.choice([None, rand_str(r, 10)]))
    elif op == "record_handoff":
        args = [agent, r.choice(AGENTS), r.randint(0, 5), rand_str(r, 20)]
        rand_position(r, kw, turn=False)
        maybe(r, kw, "return_to_parent", r.choice([True, False]))
    elif op == "record_memory_write":
        args = [agent, rand_value(r, 2)]
        rand_position(r, kw)
    elif op == "record_guardrail":
        args = [agent, rand_str(r, 8)]
        rand_position(r, kw)
        maybe(r, kw, "blocked", r.choice([True, False]))
        maybe(r, kw, "modified", r.choice([True, False]))
        maybe(r, kw, "detail", rand_value(r, 2))
    else:
        args = [agent]
        kw["stage"] = r.randint(0, 4)
        rand_position(r, kw)
        maybe(r, kw, "label", rand_str(r, 8))
    return {"op": op, "args": args, "kwargs": kw}


def replay(i: dict) -> dict:
    """Run the recorded ops on a real TraceRecorder; timestamps are not compared."""
    def call(rec: TraceRecorder, op: dict) -> str:
        args = op["args"]
        if op["op"] == "record":  # the kind travels as its wire value
            args = [StepKind(args[0]), *args[1:]]
        return getattr(rec, op["op"])(*args, **op["kwargs"])

    rec = TraceRecorder(i["run_id"], i["root_agent"], i["user_query"], checkpoint=i["checkpoint"])
    ids = []
    for op in i["ops"]:
        if op["op"] == "absorb":
            branch = TraceRecorder(i["run_id"] + ":b", i["root_agent"], checkpoint=i["checkpoint"])
            for b in op["branch"]:
                call(branch, b)
            rec.absorb(branch.trace.steps, **op["kwargs"])
        else:
            ids.append(call(rec, op))
    d = rec.build_trace(**i["build"]).to_dict()
    d["created_at"] = None
    for s in d["steps"]:
        s["started_at"] = None
    return {"ids": ids, "last_step_id": rec.last_step_id(), "trace": d}


def gen_recorder(r):
    out = []
    for i in range(N // 2):
        ops = []
        for _ in range(r.randint(0, 8)):
            if r.random() < 0.2:
                ops.append({"op": "absorb", "branch": [rand_op(r) for _ in range(r.randint(0, 4))],
                            "kwargs": {"stage": r.randint(0, 3), "label": rand_str(r, 8),
                                       "orchestrator_name": r.choice(AGENTS)}})
            else:
                ops.append(rand_op(r))
        build = {}
        maybe(r, build, "final_response", rand_str(r, 20))
        maybe(r, build, "status", r.choice(["success", "error"]))
        inp = {"run_id": "run-" + rand_str(r, 6), "root_agent": r.choice(AGENTS), "user_query": rand_str(r, 20),
               "checkpoint": r.choice([True, False]), "ops": ops, "build": build}
        out.append(case("trace", "recorder", i, "derive", "json-ordered", inp, replay(inp),
                        "TraceRecorder record_* vocabulary and absorb; created_at/started_at nulled"))
    return out


GENERATORS = {"decision-trace-v2": gen_v2, "override": gen_override, "redacted": gen_redacted, "diff": gen_diff, "keys": gen_keys,
              "isoformat": gen_isoformat, "from-dict-errors": gen_from_dict_errors, "recorder": gen_recorder}


def main() -> None:
    run(GENERATORS, OUT, "trace")


if __name__ == "__main__":
    main()
