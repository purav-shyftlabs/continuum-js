"""Generate conformance/fixtures/llm-anthropic/*.json from the real AnthropicProvider (spec 03 section 3.7).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_llm_anthropic.py

split-messages  AnthropicProvider._split_messages over generated OpenAI-style histories: system
                messages with and without cache_control, tool results merged into a previous user
                message (list content kept, string content replaced), assistant tool calls with valid,
                invalid and missing arguments, dropped roles (function, developer, unknown)
request         AnthropicProvider._build_kwargs over generated configs: every optional param set or
                None, learned temperature rejections, response_format / json_mode with and without
                tools, enforce_schema on and off, tools and every tool_choice shape
"""

from __future__ import annotations

import json

from _common import FIXTURES, case, error, run
from generate_pycompat import nonintegral_float, rand_key, rand_str, rand_value

from continuum.llm.config import LLMConfig
from continuum.llm.providers.anthropic_provider import AnthropicProvider

OUT = FIXTURES
N = 200
AREA = "llm-anthropic"


def maybe(r, make, p_none=0.35):
    return None if r.random() < p_none else make()


def tool_call(r):
    roll = r.random()
    fn = {"name": rand_str(r, 6)}
    if roll < 0.5:
        fn["arguments"] = json.dumps({rand_key(r): rand_value(r) for _ in range(r.randint(0, 3))})
    elif roll < 0.7:
        fn["arguments"] = r.choice(["", "{", "not json", "[1, 2]", "null", "\"s\""])
    # else: no arguments key ("{}" default)
    tc = {"type": "function", "function": fn}
    if r.random() < 0.9:
        tc["id"] = rand_str(r, 6)
    return tc


def content(r):
    roll = r.random()
    if roll < 0.6:
        return rand_str(r, 12)
    if roll < 0.75:
        return r.choice([None, ""])
    return [{"type": "text", "text": rand_str(r, 6)} for _ in range(r.randint(1, 2))]


def message(r):
    role = r.choice(["system", "user", "user", "assistant", "assistant", "tool", "tool", "function",
                     "developer", None])
    m = {} if role is None else {"role": role}
    if role == "system":
        m["content"] = r.choice([rand_str(r, 12), "", None])
        if r.random() < 0.3:
            m["cache_control"] = r.choice([{"type": "ephemeral"}, None, {}])
    elif role == "tool":
        m["content"] = content(r)
        if r.random() < 0.85:
            m["tool_call_id"] = rand_str(r, 6)
    elif role == "assistant":
        m["content"] = content(r)
        if r.random() < 0.5:
            m["tool_calls"] = [tool_call(r) for _ in range(r.randint(0, 2))]
    else:
        m["content"] = content(r)
    return m


def history(r):
    return [message(r) for _ in range(r.randint(0, 7))]


def gen_split(r):
    out = []
    for n in range(N):
        msgs = history(r)
        try:
            system, converted = AnthropicProvider(api_key="sk-test")._split_messages(json.loads(json.dumps(msgs)))
            expected = {"system": system, "messages": converted}
        except TypeError as e:
            expected = error(e)
        out.append(case(AREA, "split-messages", n, "encode", "json-ordered", {"messages": msgs}, expected))
    return out


MODELS = ["claude-sonnet-4-5", "anthropic/claude-opus-4-8", "claude/claude-3-haiku", "claude-3-5-sonnet-20241022",
          "anthropic/claude/x"]


def schema_format(r):
    props = {rand_key(r): {"type": r.choice(["string", "number", "integer", "boolean"])}
             for _ in range(r.randint(0, 3))}
    return {"type": "json_schema",
            "json_schema": {"name": rand_str(r, 8) or "S", "schema": {"type": "object", "properties": props}}}


def tool(r):
    fn = {"name": rand_str(r, 8) or "t"}
    if r.random() < 0.7:
        fn["description"] = r.choice([rand_str(r, 8), None, ""])
    if r.random() < 0.7:
        fn["parameters"] = r.choice([{"type": "object"}, None, {"type": "object", "properties": {"q": {"type": "string"}}}])
    return {"type": "function", "function": fn}


def config_input(r):
    return {
        "model": r.choice(MODELS),
        "temperature": maybe(r, lambda: abs(nonintegral_float(r)) % 1),
        "max_tokens": maybe(r, lambda: r.randint(0, 100_000)),
        "top_p": maybe(r, lambda: abs(nonintegral_float(r)) % 1),
        "stop": maybe(r, lambda: r.choice([rand_str(r, 4), [rand_str(r, 4) for _ in range(r.randint(0, 3))]])),
        "timeout": r.choice([0, 0, r.randint(1, 600)]),
        "response_format": r.choice([None, None, {"type": "json_object"}, schema_format(r)]),
        "json_mode": r.random() < 0.3,
    }


def gen_request(r):
    out = []
    for n in range(N):
        cfg = config_input(r)
        msgs = history(r)
        inp = {
            "messages": msgs,
            "config": cfg,
            "tools": r.choice([None, [], [tool(r) for _ in range(r.randint(1, 2))]]),
            "tool_choice": r.choice([None, "auto", "required", "none", "other",
                                     {"type": "function", "function": {"name": "f"}}, {"type": "auto"}]),
            "enforce_schema": r.random() < 0.5,
            "learned": r.random() < 0.3,
        }
        AnthropicProvider._temp_unsupported.clear()
        provider = AnthropicProvider(api_key="sk-test")
        if inp["learned"]:
            AnthropicProvider._temp_unsupported.add(provider._normalize_model(cfg["model"]))
        try:
            expected = provider._build_kwargs(json.loads(json.dumps(msgs)), LLMConfig(**cfg), inp["tools"],
                                              inp["tool_choice"], enforce_schema=inp["enforce_schema"])
        except TypeError as e:
            expected = error(e)
        AnthropicProvider._temp_unsupported.clear()
        out.append(case(AREA, "request", n, "encode", "json-ordered", inp, expected))
    return out


GENERATORS = {"split-messages": gen_split, "request": gen_request}


def main() -> None:
    run(GENERATORS, OUT, AREA)


if __name__ == "__main__":
    main()
