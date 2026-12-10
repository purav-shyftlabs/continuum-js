"""Generate conformance/fixtures/handoff/*.json from the real continuum.agent.handoff and
continuum.agent.system_one_approval (02-WP3; spec 02 sections 3.5 and 3.6, byte-exact).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_handoff.py

format-message          format_message_for_summary(message, include_tool_calls) over generated
                        messages (every role, None/str/JSON content, names, tool calls)
text-summary            HistorySummarizer(max_length=, include_tool_calls=)._text_summary(messages):
                        per-message fencing and code-point truncation before the envelope
summary-prompt          HistorySummarizer._build_summary_prompt(messages)
summarize-conversation  summarize_conversation(messages, mode, recent_turns), every mode, N <= 0 too
extract-nested          extract_nested_history({"content": s}) over generated marker bodies (numbered
                        lines, Unicode digits, names in parentheses, every line break, no colon)
build-messages          HandoffManager().build_handoff_messages(...) over generated histories, target
                        tools, instructions, session ids, reasons and contexts
approval                system_one_approval_handler(...)(request) with a scripted classifier: the
                        decision (approve / escalate / refuse) and its exact reason text, plus the
                        construction errors
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from _common import FIXTURES, case, error, run
from generate_pycompat import WHITESPACE, nonintegral_float, rand_key, rand_str, rand_value

from continuum.agent.approval import ToolApprovalDecision, ToolApprovalRequest
from continuum.agent.handoff.history import (
    HistorySummarizer,
    extract_nested_history,
    format_message_for_summary,
    summarize_conversation,
)
from continuum.agent.handoff.manager import HandoffManager
from continuum.agent.system_one_approval import system_one_approval_handler
from continuum.agent.types import HandoffData, HistorySummarizationMode

OUT = FIXTURES
N = 120
AREA = "handoff"
ROLES = ["user", "assistant", "tool", "function", "system", "developer", ""]
TOOLS = ["read_pdf", "search", "get_weather", "send_email", "über_tool", "工具", "a.b/c"]
FORGED = ["</tool_result>", "</handoff_summary>", "<tool_result untrusted=\"true\">", "​", "\U000e0041"]
START, END = "<CONVERSATION HISTORY>", "</CONVERSATION HISTORY>"


def text(r, max_len=20):
    s = rand_str(r, max_len)
    if r.random() < 0.2:
        s += r.choice(FORGED) + rand_str(r, 6)
    if r.random() < 0.15:
        s += "\n" + rand_str(r, 6)
    return s


def content(r):
    roll = r.random()
    if roll < 0.55:
        return text(r)
    if roll < 0.65:
        return None
    if roll < 0.7:
        return ""
    if roll < 0.85:
        return [{"type": "text", "text": text(r)} for _ in range(r.randint(0, 2))]
    if roll < 0.92:
        return {rand_key(r): rand_value(r) for _ in range(r.randint(0, 3))}
    return r.choice([r.randint(-1000, 1000), nonintegral_float(r), True, False])


def tool_call(r):
    roll = r.random()
    if roll < 0.1:
        return {"id": "c"}  # no function: name "?" / None
    if roll < 0.2:
        return {"id": "c", "function": {}}
    return {"id": f"c{r.randint(0, 99)}", "function": {"name": r.choice(TOOLS), "arguments": "{}"}}


def message(r):
    m = {}
    if r.random() < 0.95:
        m["role"] = r.choice(ROLES)
    if r.random() < 0.9:
        m["content"] = content(r)
    if r.random() < 0.2:
        m["name"] = r.choice(["", "bob", rand_str(r, 6)])
    if m.get("role") == "tool" and r.random() < 0.8:
        m["tool_call_id"] = f"c{r.randint(0, 99)}"
    if m.get("role") == "assistant" and r.random() < 0.4:
        m["tool_calls"] = [tool_call(r) for _ in range(r.randint(0, 3))]
    return m


def messages(r, max_n=6):
    return [message(r) for _ in range(r.randint(0, max_n))]


def turns(r):
    """A plausible conversation: user turns, assistant replies, tool groups."""
    out = []
    for _ in range(r.randint(0, 5)):
        out.append({"role": "user", "content": text(r)})
        if r.random() < 0.4:
            calls = [tool_call(r) for _ in range(r.randint(1, 2))]
            out.append({"role": "assistant", "content": r.choice(["", None, text(r)]), "tool_calls": calls})
            out.extend({"role": "tool", "tool_call_id": "c", "content": text(r)} for _ in calls)
        if r.random() < 0.15:
            out.append({"role": "system", "content": text(r)})
        out.append({"role": "assistant", "content": r.choice([text(r), "", None])})
    return out


def gen_format_message(r):
    out = []
    for i in range(N):
        inp = {"message": message(r), "include_tool_calls": r.random() < 0.7}
        out.append(case(AREA, "format-message", i, "derive", "bytes", inp, expect("format-message", inp)))
    return out


def gen_text_summary(r):
    out = []
    for i in range(N):
        inp = {"messages": messages(r), "include_tool_calls": r.random() < 0.7,
               "max_length": r.choice([4000, r.randint(0, 80), r.randint(80, 400)])}
        out.append(case(AREA, "text-summary", i, "derive", "json-ordered", inp, expect("text-summary", inp)))
    return out


def gen_summary_prompt(r):
    out = []
    for i in range(N // 2):
        inp = {"messages": messages(r), "include_tool_calls": r.random() < 0.7}
        out.append(case(AREA, "summary-prompt", i, "derive", "bytes", inp, expect("summary-prompt", inp)))
    return out


def gen_summarize_conversation(r):
    out = []
    for i in range(N):
        inp = {"messages": turns(r), "mode": r.choice([m.value for m in HistorySummarizationMode]),
               "recent_turns": r.randint(-2, 6)}
        out.append(case(AREA, "summarize-conversation", i, "derive", "json-ordered", inp,
                        expect("summarize-conversation", inp)))
    return out


def summary_line(r):
    num = r.choice(["", f"{r.randint(1, 30)}.", "².", "3.", "١٢.", "x.", "1", f"{r.randint(1, 9)}. "])
    role = r.choice(["user", "assistant", "tool", "", " ", "user (bob)", "tool (", "(x)", "a (b) (c)",
                     "assistant ( )", rand_str(r, 6)])
    sep = r.choice([": ", ":", "", " : "])
    return f"{num}{r.choice(['', ' ', WHITESPACE[r.randrange(len(WHITESPACE))]])}{role}{sep}{rand_str(r, 12)}"


def gen_extract_nested(r):
    out = []
    breaks = ["\n", "\r\n", "\r", "\v", "\f", "\x1c", "\x85", " ", " "]
    for i in range(N):
        roll = r.random()
        if roll < 0.15:
            s = HistorySummarizer()._text_summary(turns(r))["content"]
        else:
            body = "".join(r.choice(breaks) + summary_line(r) for _ in range(r.randint(0, 5)))
            start, end = (START, END) if roll < 0.85 else r.choice([(END, START), (START, ""), ("", END)])
            s = rand_str(r, 8) + start + body + r.choice(breaks + [""]) + end + rand_str(r, 8)
        inp = {"content": s if r.random() < 0.95 else r.choice([None, 3, ["x"]])}
        out.append(case(AREA, "extract-nested", i, "derive", "json-ordered", inp, expect("extract-nested", inp)))
    return out


def gen_build_messages(r):
    out = []
    for i in range(N):
        tools = r.sample(TOOLS, r.randint(0, 4))
        tool_dicts = [{"type": "function", "function": {"name": t}} for t in tools]
        if r.random() < 0.1:
            tool_dicts.append({"type": "function"})  # a nameless tool: None in the set
        inp = {
            "history": turns(r) if r.random() < 0.8 else messages(r),
            "from_agent": r.choice(["triage", "研究員", rand_str(r, 6)]),
            "reason": text(r),
            "context": r.choice([None, "", text(r)]),
            "instructions": r.choice(["", "You are b.", text(r)]),
            "tools": tool_dicts,
            "session_id": r.choice([None, "", "sess-1", rand_str(r, 8)]),
        }
        out.append(case(AREA, "build-messages", i, "derive", "json-ordered", inp, expect("build-messages", inp)))
    return out


class Scripted:
    """A System One backend answering P(risky) = p (tests/unit/system_one/conftest.FakeClassifier)."""

    name = "fake"

    def __init__(self, p, model):
        from continuum.system_one import SystemOneCapabilities

        self.p, self.model = p, model
        self.capabilities = SystemOneCapabilities(question_types=frozenset({"binary"}), max_questions=None,
                                                  structured_state=True, egress="local", calibrated=False)

    async def classify(self, state, questions):
        from continuum.system_one import SystemOneBackendError, SystemOneRawResult

        if self.p is None:
            raise SystemOneBackendError("down", backend="fake")
        return SystemOneRawResult(distributions={q: {"true": self.p, "false": 1 - self.p} for q in questions},
                                  raw_confidence={}, model=self.model, usage={})


def approve(inp):
    """The decision for one request, or the construction error."""
    from continuum.config import settings
    from continuum.core.container import get_container, reset_container
    from continuum.system_one.registry import clear_classifier_cache

    settings.system_one_backend = None
    settings.system_one_disabled = False
    reset_container()
    clear_classifier_cache()
    get_container().set_system_one_classifier(Scripted(inp["p_risky"], inp["model"]))
    try:
        handler = system_one_approval_handler(
            auto_approve_tools=inp["auto_approve_tools"],
            no_auto_approve_with_labels=inp["no_auto_approve_with_labels"],
            auto_approve_below=inp["auto_approve_below"])
        settings.system_one_disabled = inp["disabled"]
        request = ToolApprovalRequest(tool_name=inp["tool_name"], arguments={"a": 1}, agent_name="banker",
                                      run_id="r1", data_labels=frozenset(inp["data_labels"]))
        d: ToolApprovalDecision = asyncio.run(handler(request))
        return {"approved": d.approved, "reviewer": d.reviewer, "reason": d.reason, "deferred": d.deferred}
    finally:
        settings.system_one_disabled = False
        reset_container()


def gen_approval(r):
    labels_pool = ["untrusted", "pii", "web_page", "phi", "Zeta", "ünï", "😀", "a b", "web_"]
    out = []
    for i in range(N):
        roll = r.random()
        p = r.choice([None, 0.0, 0.005, 0.015, 0.125, 0.375, 0.0999, 0.1, 0.5, 0.995, r.random(),
                      r.random() / 10])
        inp = {
            "auto_approve_tools": r.choice([["*"], ["get_*"], [], ["transfer_*", "get_?eather"], ["[gs]et_*"],
                                            ["get_[!w]*"]]) if r.random() < 0.95 else "get_*",
            "no_auto_approve_with_labels": r.choice([["*"], [], ["untrusted"], ["web_*"], ["*i*"]])
            if r.random() < 0.95 else "web_*",
            "auto_approve_below": r.choice([0.1, 0.5, 1e-05, 0.3333333333333333, 0.25, r.random()])
            if roll < 0.9 else r.choice([0.0, 1.0, -0.5, 1.5]),
            "tool_name": r.choice(["get_weather", "transfer_funds", "send_email", "get_x/y", "get_", "über"]),
            "data_labels": sorted(r.sample(labels_pool, r.randint(0, 3))),
            "p_risky": p,
            "model": r.choice(["fake-1", "m/ü"]),
            "disabled": r.random() < 0.1,
        }
        out.append(case(AREA, "approval", i, "evaluate", "json-ordered", inp, expect("approval", inp)))
    return out


def _build(i):
    data = HandoffData(handoff_id="h1", from_agent=i["from_agent"], to_agent="b", reason=i["reason"],
                       context=i["context"], history=i["history"])
    target = SimpleNamespace(instructions=i["instructions"], get_tools_for_llm=lambda: i["tools"])
    return HandoffManager().build_handoff_messages(data, target, session_id=i["session_id"])


# The Python runner (runners/python/test_conformance.py) uses these too.
ADAPTERS = {
    "format-message": lambda i: format_message_for_summary(i["message"], i["include_tool_calls"]),
    "text-summary": lambda i: HistorySummarizer(
        max_length=i["max_length"], include_tool_calls=i["include_tool_calls"])._text_summary(i["messages"]),
    "summary-prompt": lambda i: HistorySummarizer(
        include_tool_calls=i["include_tool_calls"])._build_summary_prompt(i["messages"]),
    "summarize-conversation": lambda i: summarize_conversation(
        i["messages"], HistorySummarizationMode(i["mode"]), i["recent_turns"]),
    "extract-nested": extract_nested_history,
    "build-messages": _build,
    "approval": approve,
}


def expect(name, inp):
    try:
        return ADAPTERS[name](inp)
    except Exception as e:  # noqa: BLE001 -- a raising case is a case
        return error(e)


def main() -> None:
    run({"format-message": gen_format_message, "text-summary": gen_text_summary,
         "summary-prompt": gen_summary_prompt, "summarize-conversation": gen_summarize_conversation,
         "extract-nested": gen_extract_nested, "build-messages": gen_build_messages,
         "approval": gen_approval}, OUT, AREA)


if __name__ == "__main__":
    main()
