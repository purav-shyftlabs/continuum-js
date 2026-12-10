"""Generate conformance/fixtures/agent/*.json from the real continuum.agent types and exceptions (01-WP1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_agent.py
"""

from __future__ import annotations

import datetime as dt
import json

from _common import FIXTURES, case, error, rand_iso, run
from generate_agent_base import GENERATORS as BASE_GENERATORS  # 01-WP2
from generate_pycompat import nonintegral_float, rand_float, rand_key, rand_str, rand_value

from continuum.agent import exceptions as exc
from continuum.agent.types import (
    AgentEvent,
    AgentResponse,
    EventType,
    Handoff,
    HandoffData,
    ResponseStatus,
    RunContext,
    RunState,
    RunStatus,
    TokenUsage,
    ToolExecutionSummary,
)
from continuum.agent.utils.circuit_breaker import CircuitBreakerOpen
from continuum.exceptions import PolicyDeniedError

OUT = FIXTURES
N = 40
AGENTS = ["triage", "refund-officer", "研究員", "agent ü", ""]
LABELS = ["pii", "phi", "finance", "Zeta", "ünïcode", "😀", "𝔘", "ﬁ", "a b"]


def opt(r, value, p=0.5):
    return value if r.random() < p else None


def rand_usage(r) -> dict:
    def count():
        return r.choice([r.randint(0, 10**6), r.randint(0, 2**40), 0, None, True, nonintegral_float(r)])

    models = {rand_key(r): {k: count() for k in ("prompt_tokens", "completion_tokens", "total_tokens")
                            if r.random() < 0.9} for _ in range(r.randint(0, 3))}
    u = {"prompt_tokens": count(), "completion_tokens": count(), "total_tokens": count(), "model_usage": models}
    for k in list(u):
        if r.random() < 0.1:
            del u[k]
    return u


def int_usage(r) -> dict:
    def n():
        return r.randint(0, 10**6)

    return {"prompt_tokens": n(), "completion_tokens": n(), "total_tokens": n(),
            "model_usage": {rand_key(r): {"prompt_tokens": n(), "completion_tokens": n(), "total_tokens": n()}
                            for _ in range(r.randint(0, 2))}}


def rand_messages(r) -> list:
    return [{"role": r.choice(["user", "assistant", "tool", "system"]), "content": rand_value(r, 1)}
            for _ in range(r.randint(0, 4))]


def rand_handoff(r, with_ts=True) -> dict:
    h = {"handoff_id": "handoff_%012x" % r.getrandbits(48), "from_agent": r.choice(AGENTS),
         "to_agent": r.choice(AGENTS), "reason": rand_str(r, 20), "context": opt(r, rand_str(r, 20)),
         "history": rand_messages(r), "history_summary": opt(r, rand_str(r, 30)),
         "metadata": {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))}}
    if with_ts:
        h["timestamp"] = rand_iso(r)
    for k in ("context", "history", "history_summary", "metadata"):
        if r.random() < 0.15:
            del h[k]
    return h


def gen_run_state(r):
    out = []
    for i in range(N):
        d = {"run_id": "run_%016x" % r.getrandbits(64), "session_id": opt(r, rand_str(r, 12)),
             "user_id": opt(r, rand_str(r, 12)), "current_agent": r.choice(AGENTS),
             "agent_stack": r.sample(AGENTS, r.randint(0, 3)), "entry_agent": r.choice(AGENTS),
             "messages": rand_messages(r), "pending_tool_calls": [{"id": rand_str(r, 6)}] * r.randint(0, 2),
             "handoff_chain": [rand_handoff(r) for _ in range(r.randint(0, 2))],
             "current_handoff": opt(r, rand_handoff(r), 0.2), "status": r.choice(list(RunStatus)).value,
             "turn_count": r.randint(0, 30), "max_turns": r.choice([25, r.randint(1, 100)]),
             "metadata": {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))},
             "trace_id": opt(r, "%032x" % r.getrandbits(128)), "parent_span_id": opt(r, rand_str(r, 8)),
             "created_at": rand_iso(r), "updated_at": rand_iso(r), "usage": int_usage(r)}
        for k in list(d):
            if k not in ("run_id", "created_at", "updated_at") and r.random() < 0.1:
                del d[k]
        out.append(case("agent", "run-state", i, "roundtrip", "bytes", d,
                        json.dumps(RunState.from_dict(d).to_dict()),
                        "RunState.from_dict then json.dumps(to_dict()): the Redis run-state value"))
    for j, d in enumerate([{}, {"run_id": "r", "status": "bogus"}, {"run_id": "r", "status": 3},
                           {"run_id": "r", "created_at": "2020-13-01"}]):
        try:
            expected = json.dumps(RunState.from_dict(d).to_dict())
        except Exception as e:  # noqa: BLE001 - the expected Python error
            expected = error(e)
        out.append(case("agent", "run-state", N + j, "decode", "bytes", d, expected))
    return out


def gen_handoff_data(r):
    out = []
    for i in range(N):
        d = rand_handoff(r)
        out.append(case("agent", "handoff-data", i, "roundtrip", "bytes", d,
                        json.dumps(HandoffData.from_dict(d).to_dict())))
    for j, key in enumerate(["handoff_id", "from_agent", "to_agent", "reason"]):
        d = rand_handoff(r)
        del d[key]
        try:
            HandoffData.from_dict(d)
        except KeyError as e:
            out.append(case("agent", "handoff-data", N + j, "decode", "bytes", d, error(e)))
    return out


def gen_token_usage_add(r):
    out = []
    for i in range(N):
        inp = {"a": rand_usage(r), "b": rand_usage(r)}
        expected = TokenUsage.from_dict(inp["a"]).add(TokenUsage.from_dict(inp["b"])).to_dict()
        expected["model_usage"] = dict(sorted(expected["model_usage"].items()))  # set order: not stable
        out.append(case("agent", "token-usage-add", i, "derive", "json", inp, expected,
                        "from_dict(a).add(from_dict(b)).to_dict(): int(x or 0); model_usage order is a set's"))
    return out


def gen_tool_summary(r):
    out = []
    for i in range(N):
        ops = []
        for _ in range(r.randint(0, 6)):
            if r.random() < 0.8:
                ops.append({"op": "add", "tool_name": r.choice(["search", "get_cart", rand_str(r, 6)]),
                            "latency_ms": r.choice([nonintegral_float(r), abs(rand_float(r)) % 1e6 + 0.005]),
                            "server_name": r.choice([None, "", "shop-mcp", "crm"]), "success": r.random() < 0.6,
                            "error": r.choice([None, "", rand_str(r, 150)])})
            else:
                ops.append({"op": "auth", "jwt_expiry": opt(r, rand_str(r, 10)),
                            "api_key_id": r.choice([None, "", rand_str(r, 4), rand_str(r, 30)]),
                            "token_type": opt(r, "bearer"), "extra": {rand_key(r): rand_str(r, 5)
                                                                     for _ in range(r.randint(0, 2))}})
        s = ToolExecutionSummary()
        for op in ops:
            if op["op"] == "add":
                s.add_tool_execution(op["tool_name"], op["latency_ms"], op["server_name"], op["success"], op["error"])
            else:
                s.set_auth_info(op["jwt_expiry"], op["api_key_id"], op["token_type"], **op["extra"])
        out.append(case("agent", "tool-summary", i, "derive", "json-ordered", {"ops": ops}, s.to_dict(),
                        "ToolExecutionSummary ops then to_dict() (round(v, 2), errors cut at 100 chars)"))
    return out


def response_from(i: dict) -> AgentResponse:
    return AgentResponse(
        content=i["content"], structured_output_error=i["structured_output_error"], run_id=i["run_id"],
        agent_name=i["agent_name"], status=ResponseStatus(i["status"]), tool_calls=i["tool_calls"],
        tool_results=i["tool_results"], run_artifacts=i["run_artifacts"],
        handoff=HandoffData.from_dict(i["handoff"]) if i["handoff"] else None, messages=i["messages"],
        usage=TokenUsage.from_dict(i["usage"]), latency_ms=i["latency_ms"], turn_count=i["turn_count"],
        trace_id=i["trace_id"], span_id=i["span_id"], agents_used=i["agents_used"],
        handoff_chain=i["handoff_chain"], error=i["error"], error_type=i["error_type"],
        created_at=dt.datetime.fromisoformat(i["created_at"]),
        completed_at=dt.datetime.fromisoformat(i["completed_at"]) if i["completed_at"] else None)


def gen_agent_response(r):
    out = []
    for i in range(N):
        inp = {"content": rand_str(r, 40), "structured_output_error": opt(r, rand_str(r, 20), 0.2),
               "run_id": "run_%016x" % r.getrandbits(64), "agent_name": r.choice(AGENTS),
               "status": r.choice(list(ResponseStatus)).value,
               "tool_calls": r.choice([None, [], [{"id": "call_1", "type": "function",
                                                   "function": {"name": "f", "arguments": "{}"}}]]),
               "tool_results": opt(r, [{"tool_call_id": "call_1", "content": rand_value(r, 1)}]),
               "run_artifacts": opt(r, {"run_id": "x", "tool_artifacts": []}),
               "handoff": opt(r, rand_handoff(r), 0.3), "messages": rand_messages(r), "usage": int_usage(r),
               "latency_ms": r.randint(0, 10**5), "turn_count": r.randint(0, 25),
               "trace_id": opt(r, rand_str(r, 8)), "span_id": opt(r, rand_str(r, 8)),
               "agents_used": r.sample(AGENTS, r.randint(0, 3)), "handoff_chain": r.sample(AGENTS, r.randint(0, 2)),
               "error": opt(r, rand_str(r, 20), 0.2), "error_type": opt(r, "AgentError", 0.2),
               "created_at": rand_iso(r), "completed_at": opt(r, rand_iso(r))}
        out.append(case("agent", "agent-response", i, "derive", "bytes", inp,
                        json.dumps(response_from(inp).to_dict()), "AgentResponse(...).to_dict() as json.dumps"))
    return out


def gen_agent_event(r):
    out = []
    for i in range(N):
        inp = {"type": r.choice(list(EventType)).value, "agent_name": r.choice(AGENTS),
               "run_id": "run_%016x" % r.getrandbits(64), "data": {rand_key(r): rand_value(r, 1)
                                                                   for _ in range(r.randint(0, 3))},
               "timestamp": rand_iso(r), "trace_id": opt(r, rand_str(r, 8)), "span_id": opt(r, rand_str(r, 8))}
        e = AgentEvent(type=EventType(inp["type"]), agent_name=inp["agent_name"], run_id=inp["run_id"],
                       data=inp["data"], timestamp=dt.datetime.fromisoformat(inp["timestamp"]),
                       trace_id=inp["trace_id"], span_id=inp["span_id"])
        out.append(case("agent", "agent-event", i, "derive", "bytes", inp, json.dumps(e.to_dict()),
                        "AgentEvent(...).to_dict() as json.dumps: the streaming event payload"))
    return out


def gen_run_context(r):
    out = []
    for i in range(N):
        inp = {"run_id": "run_%016x" % r.getrandbits(64), "session_id": opt(r, rand_str(r, 8)),
               "conversation_id": opt(r, rand_str(r, 8)), "user_id": opt(r, rand_str(r, 8)),
               "trace_id": opt(r, rand_str(r, 8)), "parent_span_id": opt(r, rand_str(r, 8)),
               "agent_stack": r.sample(AGENTS, r.randint(0, 3)),
               "handoff_chain": [rand_handoff(r) for _ in range(r.randint(0, 2))],
               "retrieved_memories": [{"id": rand_str(r, 4), "memory": rand_str(r, 20)}] * r.randint(0, 2),
               "max_turns": r.randint(1, 50), "metadata": {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 2))},
               "tags": [rand_str(r, 5) for _ in range(r.randint(0, 3))], "usage": int_usage(r),
               "data_labels": r.sample(LABELS + [rand_str(r, 4)], r.randint(0, 5)), "priority": r.randint(1, 10)}
        ctx = RunContext(**{**inp, "handoff_chain": [HandoffData.from_dict(h) for h in inp["handoff_chain"]],
                            "usage": TokenUsage.from_dict(inp["usage"]), "data_labels": set(inp["data_labels"])})
        out.append(case("agent", "run-context", i, "derive", "bytes", inp, json.dumps(ctx.to_dict()),
                        "RunContext(...).to_dict(): data_labels sorted by code point"))
    return out


def s(r, n=12):
    return rand_str(r, n)


# Each exception with its keyword arguments (all passed by name; TS takes the free `message`
# positionally and the rest as an options object).
EXCEPTIONS = {
    "AgentError": lambda r: {"message": s(r, 30)},
    "AgentNotFoundError": lambda r: {"agent_name": s(r), "message": opt(r, s(r, 20), 0.3)},
    "AgentConfigurationError": lambda r: {"message": s(r, 30), "config_key": opt(r, s(r))},
    "AgentExecutionError": lambda r: {"message": s(r, 30), "turn": opt(r, r.randint(0, 30))},
    "AgentTimeoutError": lambda r: {"message": s(r, 30), "timeout": opt(r, r.randint(0, 600))},
    "MaxTurnsExceededError": lambda r: {"message": opt(r, s(r, 20), 0.3), "max_turns": opt(r, r.randint(0, 50), 0.8),
                                        "current_turn": opt(r, r.randint(0, 50), 0.8)},
    "StructuredOutputError": lambda r: {"schema_name": s(r), "reason": s(r, 30)},
    "HandoffError": lambda r: {"message": s(r, 30), "from_agent": opt(r, s(r)), "to_agent": opt(r, s(r)),
                               "handoff_id": opt(r, s(r))},
    "HandoffNotAllowedError": lambda r: {"from_agent": s(r), "to_agent": s(r),
                                         **({"reason": s(r, 20)} if r.random() < 0.5 else {})},
    "HandoffDepthExceededError": lambda r: {"current_depth": r.randint(0, 20), "max_depth": r.randint(0, 20)},
    "HandoffTargetNotFoundError": lambda r: {"from_agent": s(r), "to_agent": s(r)},
    "HandoffCycleDetectedError": lambda r: {"from_agent": s(r), "to_agent": s(r),
                                            "agent_stack": [s(r, 6) for _ in range(r.randint(0, 4))]},
    "HandoffLoopError": lambda r: {"from_agent": s(r), "to_agent": s(r), "count": r.randint(1, 10)},
    "AgentToolError": lambda r: {"message": s(r, 30), "tool_name": opt(r, s(r)),
                                 "tool_args": opt(r, {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))})},
    "ToolAccessDeniedError": lambda r: {"tool_name": s(r), "policy_name": opt(r, s(r)), "subject": opt(r, s(r)),
                                        **({"denial_message": s(r, 20)} if r.random() < 0.5 else {})},
    "ToolApprovalDeniedError": lambda r: {"tool_name": s(r), "reviewer": opt(r, s(r)), "reason": opt(r, s(r, 20)),
                                          "deferred": r.random() < 0.4},
    "MemoryAccessDeniedError": lambda r: {"operation": r.choice(["read", "write", s(r)]), "scope": opt(r, s(r)),
                                          "policy_name": opt(r, s(r))},
    "MemoryReviewRequiredError": lambda r: {"memory_ids": opt(r, [s(r, 6) for _ in range(r.randint(0, 4))], 0.8),
                                            "labels": opt(r, r.sample(LABELS, r.randint(0, 4)) * r.randint(1, 2), 0.8)},
    "ModelAccessDeniedError": lambda r: {"model": s(r), "policy_name": opt(r, s(r)), "subject": opt(r, s(r)),
                                         **({"denial_message": s(r, 20)} if r.random() < 0.5 else {})},
    "WorkflowError": lambda r: {"message": s(r, 30), "workflow_type": opt(r, s(r)), "step": opt(r, r.randint(0, 9))},
    "SequentialWorkflowError": lambda r: {"message": s(r, 30), "failed_agent": opt(r, s(r)),
                                          "step": opt(r, r.randint(0, 9))},
    "ParallelWorkflowError": lambda r: {"message": s(r, 30),
                                        "failed_agents": opt(r, [s(r, 6) for _ in range(r.randint(0, 3))])},
    "LoopWorkflowError": lambda r: {"message": s(r, 30), "iteration": opt(r, r.randint(0, 9))},
    "LoopMaxIterationsError": lambda r: {"max_iterations": r.randint(0, 50)},
    "PlannerWorkflowError": lambda r: {"message": s(r, 30), "failed_agent": opt(r, s(r))},
    "RunStateError": lambda r: {"message": s(r, 30)},
    "RunStateNotFoundError": lambda r: {"run_id": s(r)},
    "RunStatePersistenceError": lambda r: {"message": s(r, 30)},
    "RouterError": lambda r: {"message": s(r, 30), "input_text": opt(r, rand_str(r, 260))},
    "NoRouteFoundError": lambda r: {"message": opt(r, s(r, 20), 0.3),
                                    "available_routes": opt(r, [s(r, 6) for _ in range(r.randint(0, 3))]),
                                    "input_text": opt(r, s(r, 20))},
}


def base_kwargs(r) -> dict:
    kw = {}
    for k in ("agent_name", "run_id", "trace_id"):
        if r.random() < 0.4:
            kw[k] = r.choice(["", s(r)])
    if r.random() < 0.3:
        kw["context"] = {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 2))}
    if r.random() < 0.3:
        kw["original_error"] = {"type": r.choice(["ValueError", "KeyError", "RuntimeError"]), "message": s(r, 20)}
    return kw


def build_exception(i: dict) -> Exception:
    kw = dict(i["kwargs"])
    if "original_error" in kw:
        o = kw["original_error"]
        kw["original_error"] = {"ValueError": ValueError, "KeyError": KeyError, "RuntimeError": RuntimeError}[o["type"]](o["message"])
    if "context" in kw:
        kw["context"] = dict(kw["context"])
    return getattr(exc, i["cls"])(**kw)


def describe_exception(e: Exception) -> dict:
    resp = AgentResponse.error_response(e, agent_name="a", run_id="r")
    return {"name": type(e).__name__, "message": e.message, "str": str(e), "context": e.context,
            "policy_denied": isinstance(e, PolicyDeniedError),
            "error_response": {"content": resp.content, "error": resp.error, "error_type": resp.error_type}}


def gen_exceptions(r):
    out = []
    i = 0
    for cls, kwargs in EXCEPTIONS.items():
        for _ in range(4):
            inp = {"cls": cls, "kwargs": {**kwargs(r), **base_kwargs(r)}}
            try:
                expected = describe_exception(build_exception(inp))
            except TypeError:
                continue  # duplicate keyword (e.g. run_id twice): not constructible in Python either
            out.append(case("agent", "exceptions", i, "derive", "json-ordered", inp, expected,
                            "name, message, str(e) (redacted, context in key order), context, brand, error_response"))
            i += 1
    return out


def gen_ids(r):
    return [case("agent", "ids", i, "derive", "regex", {"kind": kind}, pattern)
            for i, (kind, pattern) in enumerate([("run", "^run_[0-9a-f]{16}$"), ("handoff", "^handoff_[0-9a-f]{12}$")] * 3)]


def gen_circuit_breaker_open(r):
    out = []
    for i in range(N):
        x = r.choice([r.uniform(0, 300), r.randint(0, 3000) / 20, r.randint(0, 600) / 4 + 0.05, 0.0])
        out.append(case("agent", "circuit-breaker-open", i, "derive", "bytes", {"remaining_cooldown": x},
                        str(CircuitBreakerOpen(x)), "f'{remaining:.1f}' (correctly rounded)"))
    return out


def gen_handoff_tool(r):
    out = []
    for i in range(N // 2):
        inp = {"target_agent": rand_str(r, 12), "description": rand_str(r, 40)}
        out.append(case("agent", "handoff-tool", i, "derive", "json-ordered", inp,
                        Handoff(inp["target_agent"], inp["description"]).to_tool_definition()))
    return out


def main() -> None:
    run({"run-state": gen_run_state, "handoff-data": gen_handoff_data, "token-usage-add": gen_token_usage_add,
         "tool-summary": gen_tool_summary, "agent-response": gen_agent_response, "agent-event": gen_agent_event,
         "run-context": gen_run_context, "exceptions": gen_exceptions, "ids": gen_ids,
         "circuit-breaker-open": gen_circuit_breaker_open, "handoff-tool": gen_handoff_tool,
         **BASE_GENERATORS}, OUT, "agent")


if __name__ == "__main__":
    main()
