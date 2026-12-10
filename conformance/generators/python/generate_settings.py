"""Generate conformance/fixtures/settings/*.json from the real continuum.config (spec 03 section 3.6).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_settings.py

fields       every Settings field: env name, type, default, Literal choices (declaration order)
env-parse    one env var set to a generated raw string -> the parsed value, or invalid
defaults     provider-aware defaults over generated key / explicit-model combinations
repr         repr(Settings()) over generated env (secret masking, field order)
milvus-uri   resolve_milvus_uri over generated uri / host / port
"""

from __future__ import annotations

import logging
import os
import types
import typing
from unittest import mock

from _common import FIXTURES, case, rng, run
from generate_pycompat import rand_str as _rand_str

from continuum.config import Settings, resolve_milvus_uri

OUT = FIXTURES


def rand_str(r, n):
    return _rand_str(r, n).replace("\x00", "")  # os.environ cannot hold NUL
FIELDS = Settings.model_fields
BOOL_WORDS = ["0", "1", "true", "false", "t", "f", "yes", "no", "y", "n", "on", "off"]
INT_SHAPES = ["{n}", "+{n}", "-{n}", " {n} ", "{n}.0", "{n}.5", "1_000", "0x10", "1e3", "", " ", "abc", "٣"]
FLOAT_SHAPES = ["{n}", "{n}.25", "-{n}.5", " {n} ", "1e3", "1_0.5", "inf", "nan", "-Infinity", "", "x", ".5"]


def type_name(ann) -> str:
    if typing.get_origin(ann) is typing.Literal:
        return "Literal"
    if typing.get_origin(ann) in (typing.Union, types.UnionType):
        inner = [a for a in typing.get_args(ann) if a is not type(None)]
        return f"{inner[0].__name__} | None"
    return ann.__name__


def load(env: dict[str, str], **init) -> Settings:
    with mock.patch.dict(os.environ, env, clear=True):
        return Settings(_env_file=None, **init)


def gen_fields(_r):
    out = []
    for name, f in FIELDS.items():
        exp = {"env": name.upper(), "type": type_name(f.annotation), "default": f.default}
        if exp["type"] == "Literal":
            exp["choices"] = list(typing.get_args(f.annotation))
        out.append(case("settings", "fields", len(out), "derive", "json-ordered", {"field": name}, exp))
    return out


def raw_values(r, kind: str, f) -> list[str]:
    n = lambda: str(r.randint(0, 99999))  # noqa: E731
    if kind.startswith("bool"):
        words = [r.choice(BOOL_WORDS) for _ in range(4)]
        vals = words + [w.upper() for w in words[:2]] + [f" {words[0]} ", "", "2", "maybe", rand_str(r, 4)]
    elif kind.startswith("int"):
        vals = [s.format(n=n()) for s in INT_SHAPES]
    elif kind == "float":
        vals = [s.format(n=n()) for s in FLOAT_SHAPES]
    elif kind == "Literal":
        ch = list(typing.get_args(f.annotation))
        vals = ch + [ch[0].upper() if ch[0].islower() else ch[0].lower(), f" {ch[-1]}", "", rand_str(r, 5)]
    else:
        vals = ["", " ", rand_str(r, 10), rand_str(r, 10)]
    return vals


def gen_env_parse(r):
    out = []
    for name, f in FIELDS.items():
        kind = type_name(f.annotation)
        for raw in raw_values(r, kind, f):
            key = name.upper() if r.random() < 0.8 else name
            try:
                value = getattr(load({key: raw}), name)
                # JSON has no inf/nan: non-finite floats are written as their repr.
                exp = {"float": repr(value)} if value in (float("inf"), float("-inf")) or value != value else {"value": value}
            except Exception:  # pydantic ValidationError
                exp = {"invalid": True}
            inp = {"field": name, "env": {key: raw}}
            out.append(case("settings", "env-parse", len(out), "decode", "json", inp, exp))
    return out


MODEL_VARS = ["DEFAULT_LLM_MODEL", "MEMORY_LLM_MODEL", "CONTEXT_SUMMARIZATION_MODEL",
              "ANTHROPIC_DEFAULT_MODEL", "GEMINI_DEFAULT_MODEL"]
KEY_VARS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]


def gen_defaults(r):
    out = []
    for i in range(120):
        env = {}
        for k in KEY_VARS:
            if r.random() < 0.4:
                env[k] = r.choice(["", "sk-" + rand_str(r, 8), "x"])
        for k in MODEL_VARS:
            if r.random() < 0.25:
                env[k] = r.choice(["", "gpt-4o-mini", "claude-opus-4-8", "m-" + str(r.randint(0, 99))])
        s = load(env)
        exp = {k: getattr(s, k) for k in ("default_llm_model", "memory_llm_model", "context_summarization_model")}
        out.append(case("settings", "defaults", i, "derive", "json", {"env": env}, exp))
    return out


SECRET_FIELDS = [n for n in FIELDS if any(s in n for s in ("_key", "_secret", "_password", "api_key"))]


def gen_repr(r):
    out = []
    for i in range(40):
        env = {}
        for name in r.sample(SECRET_FIELDS, r.randint(0, 5)):
            env[name.upper()] = r.choice(["", "abc", "abcd", "abcde", "sk-" + rand_str(r, 12), rand_str(r, 6)])
        for name in r.sample(list(FIELDS), 3):
            kind = type_name(FIELDS[name].annotation)
            if kind in ("str", "str | None"):
                env[name.upper()] = rand_str(r, 8)
            elif kind.startswith("int"):
                env[name.upper()] = str(r.randint(-5, 10**6))
            elif kind == "float":
                env[name.upper()] = r.choice(["0.1", "2.5", "1e-05", "1e+20", "3", "-0.0"])
        out.append(case("settings", "repr", i, "encode", "bytes", {"env": env}, repr(load(env))))
    return out


def gen_milvus_uri(r):
    logging.getLogger("continuum.config").disabled = True  # the scheme warning is not under test here
    out = []
    for i in range(60):
        uri = r.choice([None, "", "https://in03.zilliz.example", "http://h:1"])
        host = r.choice(["localhost", "milvus", "https://zilliz.example", "tcp://x", rand_str(r, 8)])
        port = r.randint(0, 65535)
        inp = {"uri": uri, "host": host, "port": port}
        out.append(case("settings", "milvus-uri", i, "derive", "bytes", inp, resolve_milvus_uri(uri, host, port)))
    return out


GENERATORS = {
    "fields": gen_fields,
    "env-parse": gen_env_parse,
    "defaults": gen_defaults,
    "repr": gen_repr,
    "milvus-uri": gen_milvus_uri,
}


def main() -> None:
    run(GENERATORS, OUT, "settings")


if __name__ == "__main__":
    main()
