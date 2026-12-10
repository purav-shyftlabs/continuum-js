"""Generate conformance/fixtures/memory/intelligence/*.json from the real IntelligentMemoryClient (05-WP5).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_memory_intelligence.py

- extract-json: `_extract_json` over the recovery shapes its comments name, then generated JSON
  (fenced, wrapped in prose, reformatted) cut at generated points; the parsed value or the error.
- prompts: the three LLM prompts (importance, entities, profile) for generated text and profiles.
- importance: `_score_importance` over generated replies (labels next to Unicode letters, case).
- entities / profile: the writes `_extract_and_store_entities` and `_update_user_profile` make for a
  generated LLM reply (and existing profile, filter), plus the exception that escapes, if any.
Lists inside profile lists are not generated: Python raises TypeError on them (unhashable), TS
dedupes them by JSON text (spec 05 §3.10).
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest import mock

from _common import FIXTURES, case, error, run
from generate_pycompat import nonintegral_float, rand_key, rand_str

from continuum.memory.client import MemoryClient
from continuum.memory.intelligence import IntelligenceConfig, IntelligentMemoryClient

OUT = FIXTURES
PROFILE_KEYS = ["preferences", "employer", "expertise_level", "communication_style", "last_topics"]
LABELS = ["trivial", "low", "medium", "high", "critical"]


# --- the Python side (the runner in conformance/runners/python mirrors these) -------------------


class FakeLLM:
    def __init__(self, reply):
        self.reply, self.prompts = reply, []

    async def chat(self, messages, **_kwargs):
        self.prompts.append(messages[0]["content"])
        return SimpleNamespace(content=self.reply)


def client() -> IntelligentMemoryClient:
    c = object.__new__(IntelligentMemoryClient)
    c._intel = IntelligenceConfig()
    return c


def make_filter(spec):
    if spec is None:
        return None
    if spec == "raise":
        def broken(_facts):
            raise RuntimeError("filter down")
        return broken
    return lambda facts: [f for f in facts if spec not in f]


def run_writes(call) -> dict:
    """Run one helper with MemoryClient.add recorded; the writes plus the escaping error, if any."""
    writes = []

    async def fake_add(self, messages, **kw):
        meta = {k: v for k, v in (kw.get("metadata") or {}).items() if k != "stored_at"}
        writes.append({"messages": messages, "user_id": kw.get("user_id"), "metadata": meta,
                       "infer": kw.get("infer", True), "filtered": kw.get("pre_store_filter") is not None})

    raised = None
    with mock.patch.object(MemoryClient, "add", fake_add), mock.patch("asyncio.sleep", mock.AsyncMock()):
        try:
            asyncio.run(call())
        except Exception as e:  # noqa: BLE001 - the escaping error is the expected value
            raised = error(e)
    return {"writes": writes, "raised": raised}


def extract_json(i):
    return IntelligentMemoryClient._extract_json(i["content"])


def prompt(i):
    c, llm = client(), FakeLLM("")
    if i["kind"] == "importance":
        asyncio.run(c._score_importance(i["text"], llm))
    elif i["kind"] == "entities":
        run_writes(lambda: c._extract_and_store_entities(i["text"], "u1", llm))
    else:
        c.get_user_profile = mock.AsyncMock(return_value=i["existing"])
        run_writes(lambda: c._update_user_profile("u1", i["text"], llm))
    return llm.prompts[0]


def importance(i):
    return asyncio.run(client()._score_importance("text", FakeLLM(i["reply"])))


def entities(i):
    c = client()
    return run_writes(lambda: c._extract_and_store_entities("text", "u1", FakeLLM(i["reply"]),
                                                            make_filter(i["filter"])))


def profile(i):
    c = client()
    c.get_user_profile = mock.AsyncMock(return_value=i["existing"])
    return run_writes(lambda: c._update_user_profile("u1", "text", FakeLLM(i["reply"]),
                                                     make_filter(i["filter"])))


# --- generated inputs ------------------------------------------------------------------------------


def key(r):
    while True:
        k = rand_key(r)
        if k != "__proto__":
            return k


def scalar(r):
    roll = r.random()
    if roll < 0.45:
        return rand_str(r)
    if roll < 0.65:
        return r.randint(-1000, 1000)
    if roll < 0.8:
        return nonintegral_float(r)
    return r.choice([None, True, False])


def value(r, depth=0):
    roll = r.random()
    if depth >= 3 or roll < 0.5:
        return scalar(r)
    if roll < 0.75:
        return [value(r, depth + 1) for _ in range(r.randint(0, 4))]
    return {key(r): value(r, depth + 1) for _ in range(r.randint(0, 4))}


def entity(r):
    roll = r.random()
    if roll < 0.02:
        return scalar(r)
    e = {}
    if r.random() < 0.9:
        names = ["John", "Acme Corp", " Maria\t", "", "  ", rand_str(r, 10), rand_str(r, 10)]
        e["name"] = r.choice(names) if r.random() < 0.96 else scalar(r)
    if r.random() < 0.8:
        e["type"] = r.choice(["person", "organization", "product", "location"]) if r.random() < 0.8 else scalar(r)
    if r.random() < 0.8:
        roll = r.random()
        if roll < 0.75:
            e["attributes"] = {r.choice([key(r), "memory_type", "importance", "role"]): value(r, 2)
                               for _ in range(r.randint(0, 3))}
        else:
            e["attributes"] = r.choice([None, [], "", "x", 0, False, [1], True, {}, {}, {}])
    if r.random() < 0.2:
        e[key(r)] = scalar(r)
    return e


def profile_value(r, k):
    roll = r.random()
    if roll < 0.5 and k in ("preferences", "last_topics"):
        return [r.choice([rand_str(r, 8), r.randint(-3, 3), nonintegral_float(r), True, False, None, "a", "b"])
                for _ in range(r.randint(0, 4))]
    if roll < 0.8:
        return rand_str(r, 12)
    return r.choice([None, 0, 7, 0.5, True, False, "", [], {}, {key(r): scalar(r)}, ["x"]])


def profile_dict(r):
    keys = PROFILE_KEYS + [key(r), "ssn"]
    return {k: profile_value(r, k) for k in r.sample(keys, r.randint(0, len(keys)))}


def dump(r, v) -> str:
    """JSON text as an LLM might send it: compact or indented, fenced, wrapped in prose."""
    text = json.dumps(v, ensure_ascii=r.random() < 0.5, indent=r.choice([None, None, 2]),
                      separators=r.choice([None, (",", ":")]))
    roll = r.random()
    if roll < 0.25:
        text = f"```{r.choice(['json', 'JSON', ''])}\n{text}\n```"
    elif roll < 0.4:
        text = f"{rand_str(r, 20)}{text}{rand_str(r, 20)}"
    return r.choice(["", " ", "\n"]) + text


def cut(r, text) -> str:
    return text[: r.randint(0, len(text))] if r.random() < 0.5 else text


SEEDS = [
    '```json\n{"a": 1}\n```', '```JSON\n[1, 2]\n```', '{"a": 1}', "[1, 2, 3]", "", "   ", "no json here",
    '{"entities": [{"name": "A"}, {"name": "B"}, {"name": "C',
    '{"k": "v", "k2":', '{"prefs": ["a", "b', '{"employer": "Stripe', '{"employer": "St\\"ri',
    'Sure! {"a": {"b": [1, {"c": 2}]}} trailing }', 'x {"a": 1} y {"b": 2}', '{"a": } {"b": 1}',
    "prefix [1, 2] suffix", "[1, 2", "}{", "]", '{"a": [1, 2, {"b": 3}', '{"x": [{"a": 1}, {"b"}, {"c": 3}]}',
    '{"x": [ ]', '{"a": "b,c"', '{"a": "\\\\", "b', '```\n{"a": 1,\n```', '"just a string"', "42", "null",
    '{"a": [1, [2, {"b": "]}"', '{"entities": []}', '{"ü": [{"ß": 1}, {"x": 2', '{"a\\u00e9": [{"z": 1}]',
]


def gen_extract_json(r):
    inputs = list(SEEDS)
    for _ in range(120):
        doc = r.choice([
            {"entities": [entity(r) for _ in range(r.randint(0, 4))]},
            profile_dict(r),
            value(r),
        ])
        text = dump(r, doc)
        inputs.append(text)
        inputs += [text[: r.randint(0, len(text))] for _ in range(8)]
    out = []
    for n, content in enumerate(inputs):
        inp = {"content": content}
        try:
            expected = extract_json(inp)
        except json.JSONDecodeError as e:
            expected = error(e)
        out.append(case("memory", "intelligence-extract-json", n, "derive", "json-ordered", inp, expected))
    return out


def long_text(r):
    return "".join(rand_str(r, 40) for _ in range(r.randint(0, 40)))


def gen_prompts(r):
    out = []
    for n in range(90):
        kind = ("importance", "entities", "profile")[n % 3]
        inp = {"kind": kind, "text": long_text(r), "existing": r.choice([None, {}, profile_dict(r)]) if kind == "profile" else None}
        out.append(case("memory", "intelligence-prompts", n, "derive", "bytes", inp, prompt(inp)))
    return out


def gen_importance(r):
    out = []
    for n in range(150):
        extra = ["highly", "important", "not", "lowest", "ﬁ", "é", "_", "1"]
        words = [r.choice(LABELS + (extra if r.random() < 0.4 else [])) for _ in range(r.choice([1, 1, 1, 0, 2, 3]))]
        odd = ["é", "_", "1", "中", "\u0301", "ǅ", "²"] if r.random() < 0.4 else []
        seps = [r.choice([" ", "", "**", ".", "\n", "-", "\u00a0"] + odd) for _ in range(len(words) + 1)]
        reply = "".join(s + (w.upper() if r.random() < 0.2 else w) for s, w in zip(seps, words, strict=False)) + seps[-1]
        inp = {"reply": r.choice([reply] * 6 + [None, ""]) if n > 5 else [None, "", "high", "Critical", "**critical**", "highly relevant"][n]}
        out.append(case("memory", "intelligence-importance", n, "derive", "json", inp, importance(inp)))
    return out


def gen_entities(r):
    out = []
    for n in range(150):
        roll = r.random()
        if roll < 0.85:
            ents = [entity(r) for _ in range(r.randint(0, 4))]
        else:
            ents = r.choice([None, 3, "ab", {"k": 1}, {}, True])
        doc = {"entities": ents} if r.random() < 0.95 else value(r)
        reply = cut(r, dump(r, doc)) if r.random() < 0.3 else json.dumps(doc)
        inp = {"reply": r.choice([reply] * 8 + ["", None, "nonsense"]),
               "filter": r.choice([None, None, "raise", "a", "e", "Entity"])}
        out.append(case("memory", "intelligence-entities", n, "derive", "json-ordered", inp, entities(inp)))
    return out


def gen_profile(r):
    out = []
    for n in range(150):
        doc = profile_dict(r) if r.random() < 0.9 else value(r)
        reply = cut(r, dump(r, doc)) if r.random() < 0.3 else json.dumps(doc)
        inp = {"existing": r.choice([None, {}, profile_dict(r)]),
               "reply": r.choice([reply] * 8 + ["", None, "nonsense"]),
               "filter": r.choice([None, None, "raise", "a", "e", "works at"])}
        out.append(case("memory", "intelligence-profile", n, "derive", "json-ordered", inp, profile(inp)))
    return out


GENERATORS = {
    "intelligence/extract-json": gen_extract_json,
    "intelligence/prompts": gen_prompts,
    "intelligence/importance": gen_importance,
    "intelligence/entities": gen_entities,
    "intelligence/profile": gen_profile,
}


def main() -> None:
    (OUT / "memory" / "intelligence").mkdir(parents=True, exist_ok=True)
    run(GENERATORS, OUT, "memory")


if __name__ == "__main__":
    main()
