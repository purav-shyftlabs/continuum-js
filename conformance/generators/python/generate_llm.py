"""Generate conformance/fixtures/llm/*.json from the real continuum.llm.types (spec 03 section 3.4).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_llm.py

chat-message-to-dict  ChatMessage(**input).to_dict() over generated messages: optional fields set,
                      None or absent, tool calls and function calls with provider extras (Gemini's
                      thought_signature and unknown keys), unknown message keys (ignored)
schema-prompt         schema_prompt(model) over generated Pydantic models: field types, required,
                      `T | None = None`, defaults, descriptions, nested models
response-format       to_openai_response_format(model): the json_schema response_format with
                      pydantic's model_json_schema (titles, $defs, sorted keys) over the same models
                      plus constrained, list/dict-of-type, union and extra="forbid" fields
"""

from __future__ import annotations

import typing

from _common import FIXTURES, case, run
from generate_pycompat import rand_key, rand_str, rand_value
from pydantic import BaseModel, ConfigDict, Field, create_model

from continuum.llm.structured_output import schema_prompt, to_openai_response_format
from continuum.llm.types import ChatMessage

OUT = FIXTURES
N = 300
ROLES = ["system", "user", "assistant", "tool", "function"]


def maybe_str(r):
    roll = r.random()
    if roll < 0.35:
        return "absent"
    if roll < 0.5:
        return None
    if roll < 0.6:
        return ""
    return rand_str(r, 16)


def function_call(r):
    fc = {"name": rand_str(r, 8), "arguments": rand_str(r, 16)}
    if r.random() < 0.3:
        fc["thought_signature"] = rand_str(r, 12)
    for _ in range(r.choice([0, 0, 0, 1, 2])):
        k = rand_key(r)
        if k not in fc:
            fc[k] = rand_value(r)
    if r.random() < 0.3:  # extras first in the input: to_dict still puts name, arguments first
        fc = dict(reversed(list(fc.items())))
    return fc


def tool_call(r):
    tc = {"id": rand_str(r, 8), "function": function_call(r)}
    if r.random() < 0.5:
        tc["type"] = "function"
    return tc


def message(r):
    m = {"role": r.choice(ROLES)}
    for key in ("content", "name", "tool_call_id"):
        v = maybe_str(r)
        if v != "absent":
            m[key] = v
    roll = r.random()
    if roll < 0.4:
        m["tool_calls"] = [tool_call(r) for _ in range(r.randint(0, 3))]
    elif roll < 0.5:
        m["tool_calls"] = None
    roll = r.random()
    if roll < 0.25:
        m["function_call"] = function_call(r)
    elif roll < 0.35:
        m["function_call"] = None
    if r.random() < 0.1:
        m["unknown_key"] = rand_str(r, 4)  # ChatMessage ignores unknown keys
    return m


def gen_chat_message(r):
    out = []
    for n in range(N):
        m = message(r)
        out.append(case("llm", "chat-message-to-dict", n, "encode", "json-ordered", m,
                        ChatMessage(**m).to_dict()))
    return out


TYPES = {"str": (str, "x"), "int": (int, 1), "float": (float, 0.5), "bool": (bool, False),
         "list": (list, []), "dict": (dict, {}), "Any": (typing.Any, None)}
WORDS = ["sentiment", "score", "summary", "items", "name", "lead", "ok", "reason", "tags"]


def field_spec(r, i):
    t = r.choice([*TYPES, "Literal", "nested"])
    kinds = ["required", "default"] if t in ("Any", "Literal", "nested") else \
        ["required", "default", "optional_none", "nullable_required"]
    return {"name": f"{r.choice(WORDS)}_{i}", "type": t, "kind": r.choice(kinds),
            "description": r.choice([None, "", rand_str(r, 20)]),
            "literal": [rand_str(r, 4) for _ in range(r.randint(1, 3))]}


def build_model(spec) -> type[BaseModel]:
    fields = {}
    for f in spec["fields"]:
        if f["type"] == "Literal":
            ann, default = typing.Literal[tuple(f["literal"])], f["literal"][0]
        elif f["type"] == "nested":
            ann, default = create_model(spec["nested"], value=(int, ...)), None
        else:
            ann, default = TYPES[f["type"]]
        if f["kind"] in ("optional_none", "nullable_required"):
            ann = ann | None
        default = {"required": ..., "nullable_required": ..., "optional_none": None, "default": default}[f["kind"]]
        fields[f["name"]] = (ann, Field(default, description=f["description"]))
    return create_model(spec["name"], **fields)


def gen_schema_prompt(r):
    out = []
    for n in range(N // 3):
        spec = {"name": r.choice(["Review", "Lead", "Answer"]) + str(n), "nested": f"Inner{n}",
                "fields": [field_spec(r, i) for i in range(r.randint(1, 6))]}
        out.append(case("llm", "schema-prompt", n, "derive", "bytes", spec, schema_prompt(build_model(spec))))
    return out


# Extra field types for response-format: constraints, typed containers, unions, lists of models.
EXTRA = ["str_c", "int_c", "float_c", "list_str", "list_int", "dict_int", "union", "list_nested"]
NAMES = ["intent", "steps", "lead_time", "HTTPCode", "x2y", "already_Mixed", "a__b", "camelCase"]


def response_field(r, i):
    f = field_spec(r, i)
    f["name"] = f"{r.choice(NAMES)}_{i}"
    if r.random() < 0.4:
        f["type"] = r.choice(EXTRA)
        f["kind"] = r.choice(["required", "optional_none", "nullable_required"])
        f["bounds"] = [r.randint(0, 3), r.randint(4, 9), r.randint(-5, 0), r.randint(1, 50), r.randint(1, 9)]
    return f


def extra_field(t, bounds, inner):
    lo, hi, ge, le, lt = bounds
    return {
        "str_c": lambda: (str, {"min_length": lo, "max_length": hi, "pattern": "^[a-z]"}),
        "int_c": lambda: (int, {"ge": ge, "le": le}),
        "float_c": lambda: (float, {"gt": 0, "lt": lt, "multiple_of": 0.5}),
        "list_str": lambda: (list[str], {"min_length": lo, "max_length": hi}),
        "list_int": lambda: (list[int], {}),
        "dict_int": lambda: (dict[str, int], {}),
        "union": lambda: (int | str, {}),
        "list_nested": lambda: (list[inner], {}),
    }[t]()


def build_response_model(spec) -> type[BaseModel]:
    inner = create_model(spec["nested"], value=(int, ...))
    fields = {}
    for f in spec["fields"]:
        if f["type"] in EXTRA:
            ann, constraints = extra_field(f["type"], f["bounds"], inner)
            default = ...
        elif f["type"] == "Literal":
            ann, default, constraints = typing.Literal[tuple(f["literal"])], f["literal"][0], {}
        elif f["type"] == "nested":
            ann, default, constraints = inner, None, {}
        else:
            (ann, default), constraints = TYPES[f["type"]], {}
        if f["kind"] in ("optional_none", "nullable_required"):
            ann = ann | None
        default = {"required": ..., "nullable_required": ..., "optional_none": None, "default": default}[f["kind"]]
        fields[f["name"]] = (ann, Field(default, description=f["description"], **constraints))
    config = ConfigDict(extra="forbid") if spec["forbid"] else None
    return create_model(spec["name"], __config__=config, **fields)


def gen_response_format(r):
    out = []
    for n in range(N // 3):
        spec = {"name": r.choice(["Plan", "Review", "Lead"]) + str(n), "nested": f"Inner{n}",
                "forbid": r.random() < 0.2,
                "fields": [response_field(r, i) for i in range(r.randint(1, 6))]}
        out.append(case("llm", "response-format", n, "derive", "json-ordered", spec,
                        to_openai_response_format(build_response_model(spec))))
    return out


GENERATORS = {"chat-message-to-dict": gen_chat_message, "schema-prompt": gen_schema_prompt,
              "response-format": gen_response_format}


def main() -> None:
    run(GENERATORS, OUT, "llm")


if __name__ == "__main__":
    main()
