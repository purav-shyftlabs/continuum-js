"""Generate conformance/fixtures/agent-execution/*.json from the real continuum.agent.execution
(01-WP4; spec 01 sections 3.6 and 3.9, byte-exact).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_agent_execution.py

prepare-messages  MessageBuilder.prepare_messages over generated agents (instructions, ReAct mode,
                  tools, sanitization, history turns, RAG context, input scanners that pass,
                  rewrite, refuse or crash), tool context states (hidden namespaces, session ids),
                  retrieved memories (clean, labelled, malformed, a review demand), pipeline
                  context, session history, handoff turns and string or message-list input: the
                  exact message list, user index, cache breakpoint and the service calls
handoff           HandoffExecutor.execute_handoff over generated stacks, depth limits, registries,
                  declared handoffs, policies, data labels, tool-call arguments (valid, invalid,
                  non-object JSON), target input scanners and target outcomes: the result, the run
                  state after it and the context the target ran with (check order and strings)

ADAPTERS is shared with conformance/runners/python/test_conformance.py.
"""

from __future__ import annotations

import asyncio
import json

from _common import FIXTURES, case, run
from generate_pycompat import rand_str

from continuum.agent.base import BaseAgent
from continuum.agent.config import AgentConfig, AgentMemoryConfig
from continuum.agent.exceptions import MemoryReviewRequiredError
from continuum.agent.execution.handoff_executor import HandoffExecutor
from continuum.agent.execution.message_builder import CACHE_BREAKPOINT_KEY, MessageBuilder
from continuum.agent.handoff.manager import HandoffManager
from continuum.agent.types import AgentResponse, Handoff, ResponseStatus, RunContext, RunState
from continuum.exceptions import InputBlockedError
from continuum.llm.context_management import ContextManagementConfig
from continuum.security.policy import AccessPolicy, PolicyStore
from continuum.tools.types import ToolContextState

OUT = FIXTURES
AREA = "agent-execution"
N = 150
NAMES = ["front", "billing", "refund", "triage", "agent-x", "über", "工具"]
ROLES = ["user", "assistant", "system", "tool"]


def text(r, n=16):
    return rand_str(r, n).replace("{", "(").replace("}", ")")


def scanners(r):
    out = []
    for _ in range(r.choice([0, 0, 1, 2, 3])):
        kind = r.choice(["pass", "pass", "rewrite", "block", "block-empty", "raise"])
        out.append({"kind": kind, "arg": text(r, 8)})
    return out


def build_scanners(specs, seen):
    def make(i, s):
        def scanner(t):
            seen.append(t)
            kind, arg = s["kind"], s["arg"]
            if kind == "raise":
                raise RuntimeError(arg)
            if kind == "rewrite":
                return t + arg, True, None
            if kind == "block":
                return t, False, arg
            if kind == "block-empty":
                return t, False, None
            return t, True, None

        scanner.__name__ = f"scan_{i}"
        return scanner

    return [make(i, s) for i, s in enumerate(specs)]


def tool(r, name):
    return {"type": "function", "function": {"name": name, "description": text(r, 10),
            "parameters": {"type": "object", "properties": {text(r, 5) or "q": {"type": "string"}}}}}


def message(r):
    m = {"role": r.choice(ROLES), "content": r.choice([text(r), None, ""])}
    if r.random() < 0.2:
        del m["content"]
    return m


def memory_row(r):
    roll = r.random()
    if roll < 0.1:
        return {"metadata": {"_data_labels": ["external"]}}
    row = {"memory": text(r)}
    if roll < 0.5:
        row["metadata"] = {"_data_labels": r.choice([["external"], [], ["a", "b"], "external", [1], {"x": 1}])}
    return row


def gen_prepare(r):
    cases = []
    for i in range(N):
        tool_names = r.sample(["search", "view_cart", "think_more", "send", "über"], r.randint(0, 3))
        ns = r.sample(["shop", "crm", "mail"], r.randint(0, 2))
        inp = text(r, 40) if r.random() < 0.7 else [message(r) for _ in range(r.randint(0, 3))]
        mem = r.random()
        input_ = {
            "instructions": text(r, 20) if r.random() < 0.85 else "",
            "react_mode": r.random() < 0.25,
            "tools": [tool(r, n) for n in tool_names],
            "input_sanitization": r.random() < 0.6,
            "session_history_turns": r.choice([None, None, 0, 3, 20]),
            "rag_context": text(r, 20) if r.random() < 0.3 else None,
            "scanners": scanners(r),
            "search_memories": mem < 0.6,
            "memories": [memory_row(r) for _ in range(r.randint(0, 3))],
            "memory_error": r.choice([None] * 8 + ["fail", "review"]),
            "tool_context": [[n, r.choice(["session_id", "cart"]), text(r, 8) or "v"] for n in ns],
            "hidden": r.sample(ns, r.randint(0, len(ns))),
            "pipeline_context": r.choice([None, "", text(r, 12)]),
            "session_id": r.choice([None, "sess-1", "s:" + text(r, 6)]),
            "is_handoff": r.random() < 0.2,
            "history": [message(r) for _ in range(r.randint(0, 3))],
            "input": inp,
        }
        cases.append(case(AREA, "prepare-messages", i, "evaluate", "json-ordered",
                          input_, prepare(input_)))
    return cases


class _Memory:
    def __init__(self, i):
        self.i, self.queries = i, []

    async def retrieve_memories(self, agent, query, context):
        self.queries.append(query)
        if self.i["memory_error"] == "fail":
            raise RuntimeError("memory backend down")
        if self.i["memory_error"] == "review":
            raise MemoryReviewRequiredError(memory_ids=["row-1"], labels=["external"])
        return self.i["memories"]


class _Session:
    def __init__(self, history):
        self.history, self.calls = history, []

    async def get_conversation_history(self, session_id, limit=20):
        self.calls.append([session_id, limit])
        return [dict(m) for m in self.history]


class _Executor:
    def __init__(self, hidden):
        self.hidden = hidden

    def namespaces_kept_out_of_prompt(self):
        return set(self.hidden)


def prepare(i):
    seen = []
    agent = BaseAgent(
        name="builder", instructions=i["instructions"], tools=i["tools"],
        config=AgentConfig(react_mode=i["react_mode"], input_sanitization=i["input_sanitization"],
                           session_history_turns=i["session_history_turns"], rag_context=i["rag_context"],
                           input_scanners=build_scanners(i["scanners"], seen),
                           context_management=ContextManagementConfig(enabled=False)),
        memory_config=AgentMemoryConfig(search_memories=i["search_memories"]),
    )
    state = ToolContextState()
    for ns, key, value in i["tool_context"]:
        state.set(ns, key, value)
    mem, sess = _Memory(i), _Session(i["history"])
    ctx = RunContext(run_id="run-1", session_id=i["session_id"], is_handoff=i["is_handoff"])
    if i["pipeline_context"] is not None:
        ctx.metadata["pipeline_context"] = i["pipeline_context"]
    builder = MessageBuilder(memory_service=mem, session_service=sess)
    out = {"memory_queries": mem.queries, "history_calls": sess.calls, "scanned": seen}
    try:
        messages, index = asyncio.run(builder.prepare_messages(
            agent, i["input"], ctx, tool_context_state=state, tool_executor=_Executor(i["hidden"])))
    except InputBlockedError as e:
        return {**out, "blocked": {"message": e.message, "context": e.context}}
    except MemoryReviewRequiredError:
        return {**out, "raised": "MemoryReviewRequiredError"}
    tools = [t["function"]["name"] for t in ctx.metadata["_filtered_tools"]]
    return {**out, "messages": messages, "index": index,
            "breakpoint": ctx.metadata.get(CACHE_BREAKPOINT_KEY), "filtered_tools": tools}


def gen_handoff(r):
    cases = []
    for i in range(N):
        source, target = r.sample(NAMES, 2)
        stack = r.sample([n for n in NAMES if n not in (source,)], r.randint(0, 3))
        if r.random() < 0.7:
            stack = [n for n in stack if n != target]
        roll = r.random()
        args = (json.dumps({"reason": text(r, 10), "context": r.choice([None, text(r, 10)])})
                if roll < 0.8 else
                r.choice(["{}", "not json", "[1]", "null", '"s"', "3", json.dumps({"context": 7})]))
        input_ = {
            "source": source,
            "target": target,
            "no_manager": r.random() < 0.05,
            "no_executor": r.random() < 0.05,
            "max_depth": r.choice([0, 1, 2, 3, 10, 10, 10, 10, 10]),
            "stack": stack,
            "turn_count": r.randint(0, 30),
            "max_turns": r.randint(1, 30),
            "registered": r.random() < 0.9,
            "declared": r.random() < 0.5,
            "labels": r.sample(["phi", "pii", "external"], r.randint(0, 2)),
            "deny": r.choice([None, None, {"subjects": ["phi"], "message": r.choice(["", text(r, 10)])}]),
            "args": args,
            "messages": [message(r) for _ in range(r.randint(0, 2))],
            "scanners": scanners(r),
            "fails": r.choice([None, None, None, text(r, 10) or "boom"]),
            "session_id": r.choice([None, "sess-1"]),
            "disable_memory_writes": r.random() < 0.3,
        }
        cases.append(case(AREA, "handoff", i, "evaluate", "json-ordered",
                          input_, handoff(input_)))
    return cases


class _Inner:
    def __init__(self, fails):
        self.fails, self.calls = fails, []

    async def execute_loop(self, agent, messages, context, run_state):
        self.calls.append({"messages": messages, "context": {
            "run_id": context.run_id, "session_id": context.session_id, "max_turns": context.max_turns,
            "is_handoff": context.is_handoff, "data_labels": sorted(context.data_labels),
            "agent_stack": context.agent_stack, "disable_memory_writes": context.disable_memory_writes,
            "metadata": context.metadata, "tags": context.tags, "priority": context.priority}})
        if self.fails:
            raise RuntimeError(self.fails)
        return AgentResponse(content="done:" + agent.name, agent_name=agent.name, status=ResponseStatus.SUCCESS)


def handoff(i):
    seen = []
    manager = None if i["no_manager"] else HandoffManager(max_depth=i["max_depth"])
    inner = _Inner(i["fails"])
    he = HandoffExecutor(handoff_manager=manager, agent_registry={},
                         executor=None if i["no_executor"] else inner)
    declared = [Handoff(target_agent=i["target"], description="")] if i["declared"] else []
    source = BaseAgent(name=i["source"], instructions="route", handoffs=declared)
    if i["deny"]:
        store = PolicyStore()
        store.add_policy(AccessPolicy(name="no-handoff", subjects=i["deny"]["subjects"],
                                      resources=[f"handoff:{i['target']}"], effect="deny",
                                      denial_message=i["deny"]["message"]))
        source.policy_store = store
    if i["registered"]:
        he.register_agent(BaseAgent(name=i["target"], instructions="work",
                                    config=AgentConfig(input_scanners=build_scanners(i["scanners"], seen))))
    ctx = RunContext(run_id="run-1", session_id=i["session_id"], max_turns=i["max_turns"],
                     data_labels=set(i["labels"]), disable_memory_writes=i["disable_memory_writes"])
    rs = RunState(run_id="run-1")
    for n in i["stack"]:
        rs.push_agent(n)
    rs.turn_count = i["turn_count"]
    call = {"id": "tc-1", "function": {"name": "handoff_to_" + i["target"], "arguments": i["args"]}}
    try:
        result = asyncio.run(he.execute_handoff(source, i["target"], call, i["messages"], ctx, rs))
    except Exception as e:
        return {"crash": str(e)}
    return {
        "success": result.success, "error": result.error, "from_agent": result.from_agent,
        "to_agent": result.to_agent, "returned_to_parent": result.returned_to_parent,
        "response": result.response.content if result.response else None,
        "stack": rs.agent_stack, "current_agent": rs.current_agent,
        "chain": [h.get("to_agent") for h in rs.handoff_chain], "scanned": seen, "calls": inner.calls,
    }


ADAPTERS = {"prepare-messages": prepare, "handoff": handoff}


def main() -> None:
    run({"prepare-messages": gen_prepare, "handoff": gen_handoff}, OUT, AREA)


if __name__ == "__main__":
    main()
