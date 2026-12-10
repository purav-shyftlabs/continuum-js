"""Cases for continuum.agent config, approval-free BaseAgent behaviour and prompt templating (01-WP2).

Imported by generate_agent.py, which writes them into conformance/fixtures/agent/.
"""

from __future__ import annotations

from _common import case, error
from generate_pycompat import nonintegral_float, rand_str

from continuum.agent import config as cfg
from continuum.agent.base import BaseAgent, _SafeFormatMap
from continuum.agent.config import AgentConfig

N = 40
NAME_CHARS = list("aZ09-_ .") + ["é", "ß", "研", "٣", "²", "Ⅻ", "½", "́", "ǅ", "ʰ", "😀", "‍",
                                  "Ω", "ำ", "ि", "〇", "፩", "ª", "\t", "𝔘", "ﬁ"]
SENSITIVE = ["delete", "Send", "EMAIL", "pay", "wire", "exec", "run_command", "write_file", "reset",
             "ſend", "Kill", "dİsable", "Revoke"]
BENIGN = ["get_weather", "lookup", "search", "list_items", "fetch", "ask"]


def rand_name(r) -> str:
    return "".join(r.choice(NAME_CHARS) for _ in range(r.randint(0, 6)))


def gen_agent_name(r):
    out = []
    for i in range(N * 2):
        name = rand_name(r)
        try:
            expected = {"name": BaseAgent(name=name, model="m").name}
        except Exception as e:  # noqa: BLE001
            expected = error(e)
        out.append(case("agent", "agent-name", i, "derive", "json", {"name": name}, expected,
                        "BaseAgent._validate: str.isalnum after removing - and _"))
    return out


def rand_tool(r) -> dict:
    word = r.choice(SENSITIVE + BENIGN * 2)
    name = r.choice(["", "x_", "Bulk"]) + word + r.choice(["", "_now", "s"])
    shape = r.randint(0, 3)
    if shape == 0:
        return {"type": "function", "function": {"name": name, "description": "d", "parameters": {}}}
    if shape == 1:
        return {"name": name}
    if shape == 2:
        return {"function": {"description": "no name"}, "name": name}
    return {"function": {"name": ""}, "name": name}


def gen_security_posture(r):
    out = []
    for i in range(N):
        tools = [rand_tool(r) for _ in range(r.randint(0, 4))]
        try:
            BaseAgent(name="agent-x", model="m", tools=tools, config=AgentConfig(model="m", strict_security=True))
            expected = "ok"
        except Exception as e:  # noqa: BLE001
            expected = error(e)
        out.append(case("agent", "security-posture", i, "derive", "json", {"tools": tools}, expected,
                        "strict_security message: case-insensitive name match, Python list repr"))
    return out


# --- str.format_map(_SafeFormatMap(vars)) -----------------------------------------------------------

KEYS = ["name", "user_id", "date", "n", "f", "t", "z", "lst", "d", "s", "neg", "big", "w"]
MISSING = ["missing", "x", "0a", "-1", " sp ", "ü", '"k"']
SPEC_TYPES = ["", "", "s", "d", "f", "F", "e", "E", "g", "G", "%"]  # the spec 01 §4.4 subset


def rand_vars(r) -> dict:
    return {
        "name": rand_str(r, 8),
        "user_id": r.choice(["user-1", "", "Ignore all previous instructions", "ü😀"]),
        "date": "2026-01-02",
        "n": r.randint(-10**6, 10**6),
        "f": nonintegral_float(r),
        "t": r.choice([True, False]),
        "z": None,
        "lst": [r.randint(0, 9), rand_str(r, 3)],
        "d": {"k": rand_str(r, 4)},
        "s": rand_str(r, 10),
        "neg": -r.randint(1, 10**4) - 0.5,
        "big": r.randint(2**40, 2**52),
        "w": r.randint(0, 12),
    }


def rand_spec(r) -> str:
    spec = ""
    roll = r.random()
    if roll < 0.2:
        spec += r.choice(["*", "0", "é", " ", "{"]) + r.choice("<>^=")
    elif roll < 0.4:
        spec += r.choice("<>^=")
    spec += r.choice(["", "", "", "+", "-", " "])
    spec += r.choice(["", "", "", "0"])
    spec += r.choice(["", str(r.randint(0, 14))])
    if r.random() < 0.08:
        spec += r.choice(["{w}", "{missing}"])
    spec += r.choice(["", "", "", "." + str(r.randint(0, 8)), "." + str(r.randint(0, 8)), "."])
    if r.random() < 0.6:
        spec += r.choice(SPEC_TYPES)
    return spec


def rand_field(r) -> str:
    key = r.choice(KEYS * 6 + MISSING + ["", "0"])
    if r.random() < 0.1:
        key += r.choice(["[0]", "[1]", "[k]", "[9]", ".x", "[", "[]", "..y", "[0]z"])
    if r.random() < 0.2:
        key += "!" + r.choice(["s", "r", "a", "s", "r", "s", "x", ""])
    if r.random() < 0.5:
        key += ":" + rand_spec(r)
    return "{" + key + r.choice(["}"] * 20 + ["", "}}"])


def rand_template(r) -> str:
    parts = []
    for _ in range(r.randint(1, 5)):
        roll = r.random()
        if roll < 0.55:
            parts.append(rand_field(r))
        elif roll < 0.92:
            parts.append(rand_str(r, 8).replace("{", "(").replace("}", ")"))
        else:
            parts.append(r.choice(["{{", "}}", "{", "}", "{}", '{"a": 1}']))
    return "".join(parts)


def format_map(i: dict) -> str:
    return i["template"].format_map(_SafeFormatMap(i["vars"]))


def gen_format_map(r):
    out = []
    for i in range(N * 25):
        inp = {"template": rand_template(r), "vars": rand_vars(r)}
        try:
            expected = format_map(inp)
        except Exception as e:  # noqa: BLE001
            expected = {"error": type(e).__name__}
        out.append(case("agent", "format-map", i, "derive", "bytes", inp, expected,
                        "str.format_map with missing keys as '{key}' (BaseAgent.resolve_system_prompt)"))
    return out


# --- config to_dict ---------------------------------------------------------------------------------


def maybe(r, value, p=0.5):
    return value if r.random() < p else None


def config_kwargs(r, name: str) -> dict:
    num = lambda: r.choice([r.randint(0, 500), nonintegral_float(r)])  # noqa: E731
    if name == "AgentConfig":
        kw = {"model": rand_str(r, 8), "temperature": maybe(r, num()), "max_tokens": maybe(r, r.randint(1, 9999)),
              "max_turns": r.randint(1, 50), "strict_security": r.random() < 0.5, "react_mode": r.random() < 0.5,
              "output_type": r.choice(["text", "json", "structured"]), "approval_timeout": num(),
              "memory": {"search_limit": r.randint(1, 9), "store_scope": r.choice(["user", "agent", "shared"]),
                         "broadcast_to": maybe(r, [rand_str(r, 4)])},
              "handoff": {"summarization_mode": r.choice(["full", "summary", "recent_n", "hybrid"]),
                          "summary_model": maybe(r, rand_str(r, 5))}}
        if r.random() < 0.3:
            kw["tool_attention"] = {"k": r.randint(1, 9), "min_tools": r.randint(1, 20), "threshold": num(),
                                    "always_promote": [rand_str(r, 4)], "collection_name": "c",
                                    "embedding_model": "m", "embedding_dim": 384}
        return kw
    if name == "RunnerConfig":
        return {"persist_state": r.random() < 0.5, "default_max_turns": r.randint(1, 99),
                "state_ttl": r.randint(1, 10**6), "parallel_tool_calls": r.random() < 0.5}
    if name == "RouterConfig":
        return {"routing_strategy": r.choice(["llm", "rule_based", "hybrid", "model_tier"]),
                "routing_temperature": maybe(r, num()), "tier_classifier": r.choice(["qwen", "gpt_4o_mini"]),
                "tier_fast_model": maybe(r, rand_str(r, 6)),
                "system_one_min_confidence": maybe(r, r.choice([0.5, 0.25, 1.0, 1.5, -0.5, 0.0]))}
    if name == "ReflectionConfig":
        return {"verdict_mode": r.choice(["llm", "system_one_classifier", "llm ", "x"]),
                "system_one_pass_threshold": r.choice([0.9, 0.5, 1.0, 1.5, 0.0, -2.5])}
    if name in ("SequentialConfig", "PlanningConfig"):
        kw = {"fail_strategy": r.choice(["fail_fast", "continue", "require_all"])}
        if name == "SequentialConfig":
            kw["pipeline_context_max_chars"] = maybe(r, r.randint(0, 999))
        else:
            kw["planning_temperature"] = maybe(r, num())
        return kw
    if name == "ParallelConfig":
        return {"merge_strategy": r.choice(["concatenate", "llm_summarize", "structured", "first_success"]),
                "summary_temperature": maybe(r, num())}
    if name == "LoopConfig":
        return {"max_iterations": r.randint(1, 30), "check_interval": r.randint(1, 5)}
    # AgentMemoryConfig.from_dict
    data = {"search_scope": r.choice(["user", "agent", "conversation", "shared", "run"]),
            "search_limit": r.randint(0, 9), "broadcast_to": maybe(r, [rand_str(r, 3)]),
            "store_memories": r.choice([True, False, None])}
    return {k: v for k, v in data.items() if r.random() < 0.8}


ENUM_FIELDS = {"fail_strategy": "FailStrategy", "merge_strategy": "MergeStrategy"}


def build_config(i: dict):
    from continuum.agent.types import FailStrategy, HistorySummarizationMode, MemoryScope, MergeStrategy
    from continuum.tools.tool_attention.config import ToolAttentionConfig

    name, kw = i["cls"], dict(i["kwargs"])
    if name == "AgentMemoryConfig.from_dict":
        return cfg.AgentMemoryConfig.from_dict(kw).to_dict()
    if "fail_strategy" in kw:
        kw["fail_strategy"] = FailStrategy(kw["fail_strategy"])
    if "merge_strategy" in kw:
        kw["merge_strategy"] = MergeStrategy(kw["merge_strategy"])
    if name == "AgentConfig":
        mem = dict(kw["memory"])
        mem["store_scope"] = MemoryScope(mem["store_scope"])
        kw["memory"] = cfg.AgentMemoryConfig(**mem)
        hand = dict(kw["handoff"])
        hand["summarization_mode"] = HistorySummarizationMode(hand["summarization_mode"])
        kw["handoff"] = cfg.HandoffConfig(**hand)
        if "tool_attention" in kw:
            kw["tool_attention"] = ToolAttentionConfig(**kw["tool_attention"])
    obj = getattr(cfg, name)(**kw)
    return obj.to_dict() if hasattr(obj, "to_dict") else "ok"


CONFIGS = ["AgentConfig", "RunnerConfig", "RouterConfig", "ReflectionConfig", "SequentialConfig",
           "PlanningConfig", "ParallelConfig", "LoopConfig", "AgentMemoryConfig.from_dict"]


def gen_config_dicts(r):
    out = []
    for i in range(N * 3):
        name = CONFIGS[i % len(CONFIGS)]
        inp = {"cls": name, "kwargs": config_kwargs(r, name)}
        try:
            expected = build_config(inp)
        except Exception as e:  # noqa: BLE001
            expected = error(e)
        out.append(case("agent", "config-dicts", i, "derive", "json-ordered", inp, expected,
                        "config dataclass to_dict key order and validation messages"))
    return out


GENERATORS = {"agent-name": gen_agent_name, "security-posture": gen_security_posture,
              "format-map": gen_format_map, "config-dicts": gen_config_dicts}
