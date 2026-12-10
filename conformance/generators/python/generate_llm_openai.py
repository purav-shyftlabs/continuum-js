"""Generate conformance/fixtures/llm-openai/*.json from the real OpenAI-family providers and the
timing probe (spec 03 sections 3.4 and 3.7).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_llm_openai.py

request-openai     OpenAIProvider._build_kwargs over generated LLMConfigs: reasoning and legacy
                   models (bare, openai/, azure/), every optional param set or None, learned
                   rejections, response_format / json_mode, tools, tool_choice, extra_body
request-gemini     GeminiProvider._build_kwargs over the same space (gemini/ and google/ models)
request-gateway    GatewayProvider._build_kwargs, enforce_schema on and off, bedrock-pinned, other
                   provider-qualified, auto/<tier> and bare models, every router mode
timing-describe    timing_probe._describe_request over generated request bodies (messages with
                   string, part-list and odd content, metadata, non-JSON and non-object bodies)
timing-parse       _parse_timing, _parse_usage and _parse_routing over generated headers and bodies
"""

from __future__ import annotations

import json

import httpx
from _common import FIXTURES, case, run
from generate_pycompat import nonintegral_float, rand_key, rand_str, rand_value

from continuum.llm import timing_probe as tp
from continuum.llm.config import LLMConfig
from continuum.llm.providers.gateway_provider import GatewayProvider
from continuum.llm.providers.gemini_provider import GeminiProvider
from continuum.llm.providers.openai_provider import OpenAIProvider

OUT = FIXTURES
N = 200
AREA = "llm-openai"
PARAMS = ["temperature", "top_p", "frequency_penalty", "presence_penalty", "stop", "max_tokens",
          "seed", "user"]
ROLES = ["system", "user", "assistant", "tool", "function", "developer"]


def maybe(r, make, p_none=0.35):
    return None if r.random() < p_none else make()


def schema_format(r):
    props = {rand_key(r): {"type": r.choice(["string", "number", "integer", "boolean"])}
             for _ in range(r.randint(0, 3))}
    return {"type": "json_schema",
            "json_schema": {"name": rand_str(r, 8) or "S", "schema": {"type": "object", "properties": props}}}


def tool(r):
    return {"type": "function", "function": {"name": rand_str(r, 8) or "t",
                                             "parameters": {"type": "object"}}}


def config_input(r, models):
    """Every LLMConfig field the builders read, set explicitly (no settings defaults)."""
    return {
        "model": r.choice(models),
        "temperature": maybe(r, lambda: abs(nonintegral_float(r)) % 2),
        "max_tokens": maybe(r, lambda: r.randint(1, 200_000)),
        "top_p": maybe(r, lambda: abs(nonintegral_float(r)) % 1),
        "frequency_penalty": maybe(r, lambda: nonintegral_float(r) % 2),
        "presence_penalty": maybe(r, lambda: nonintegral_float(r) % 2),
        "stop": maybe(r, lambda: r.choice([rand_str(r, 4), [rand_str(r, 4) for _ in range(r.randint(0, 3))]])),
        "seed": maybe(r, lambda: r.randint(-(2**31), 2**31)),
        "user": maybe(r, lambda: rand_str(r, 10)),
        "timeout": r.choice([0, 0, r.randint(1, 600)]),
        "response_format": r.choice([None, None, {"type": "json_object"}, schema_format(r)]),
        "json_mode": r.random() < 0.3,
        "extra_body": r.choice([None, None, {}, {rand_key(r): rand_value(r) for _ in range(r.randint(1, 3))}]),
    }


def call_input(r, models):
    return {
        "config": config_input(r, models),
        "tools": r.choice([None, [], [tool(r) for _ in range(r.randint(1, 2))]]),
        "tool_choice": r.choice([None, "auto", "required", "none",
                                 {"type": "function", "function": {"name": "f"}}]),
    }


def llm_config(c):
    return LLMConfig(**c)


OPENAI_MODELS = ["gpt-4o", "gpt-4o-mini", "gpt-3.5-turbo", "gpt-5", "gpt-5-mini", "gpt-5.2-chat-latest",
                 "o1", "o3-mini", "o4-mini", "openai/gpt-5-nano", "azure/my-deployment",
                 "azure/o3-mini", "openai/gpt-4o", "futuremodel-x", "openai/azure/gpt-5"]


def gen_request_openai(r):
    out = []
    for n in range(N):
        inp = call_input(r, OPENAI_MODELS)
        inp["learned"] = sorted(r.sample(PARAMS, r.randint(0, 3))) if r.random() < 0.3 else []
        provider = OpenAIProvider(api_key="sk-test")
        OpenAIProvider._unsupported_params.clear()
        if inp["learned"]:
            norm = provider._normalize_model(inp["config"]["model"])
            OpenAIProvider._unsupported_params[norm] = set(inp["learned"])
        inp["enforce_schema"] = r.random() < 0.5
        kwargs = provider._build_kwargs(llm_config(inp["config"]), inp["tools"], inp["tool_choice"],
                                        enforce_schema=inp["enforce_schema"])
        OpenAIProvider._unsupported_params.clear()
        out.append(case(AREA, "request-openai", n, "encode", "json-ordered", inp, kwargs))
    return out


GEMINI_MODELS = ["gemini/gemini-2.5-flash", "google/gemini-pro", "gemini/google/x", "gemini-2.5-pro"]


def gen_request_gemini(r):
    out = []
    for n in range(N):
        inp = call_input(r, GEMINI_MODELS)
        kwargs = GeminiProvider(api_key="sk-test")._build_kwargs(
            llm_config(inp["config"]), inp["tools"], inp["tool_choice"])
        out.append(case(AREA, "request-gemini", n, "encode", "json-ordered", inp, kwargs))
    return out


GATEWAY_MODELS = ["bedrock/anthropic.claude-sonnet-4-5-v1:0", "Bedrock/amazon.nova-pro-v1:0",
                  "openai/gpt-4o", "openai/gpt-5-mini", "anthropic/claude-opus-4-8",
                  "google/gemini-2.5-flash", "auto/mid", "auto/quality", "gpt-4o-mini", "gpt-5-mini",
                  "o3"]


def gen_request_gateway(r):
    out = []
    for n in range(N):
        inp = call_input(r, GATEWAY_MODELS)
        inp["router_mode"] = r.choice([None, "", "modest", "quality", "strict", "balanced"])
        inp["enforce_schema"] = r.random() < 0.6
        OpenAIProvider._unsupported_params.clear()
        gw = GatewayProvider(gateway_url="http://gw.test/v1", api_key="k", router_mode=inp["router_mode"])
        kwargs = gw._build_kwargs(llm_config(inp["config"]), inp["tools"], inp["tool_choice"],
                                  enforce_schema=inp["enforce_schema"])
        out.append(case(AREA, "request-gateway", n, "encode", "json-ordered", inp, kwargs))
    return out


def content(r):
    roll = r.random()
    if roll < 0.45:
        return rand_str(r, 20)
    if roll < 0.75:
        return [r.choice([{"type": "text", "text": rand_str(r, 10)}, {"type": "image_url"},
                          {"type": "text"}, rand_str(r, 3), {"type": "text", "text": ""}])
                for _ in range(r.randint(0, 3))]
    return r.choice([None, 42, {"text": "x"}])


def message(r):
    if r.random() < 0.05:
        return r.choice([rand_str(r, 4), 7, None])
    m = {}
    if r.random() < 0.9:
        m["role"] = r.choice(ROLES)
    if r.random() < 0.9:
        m["content"] = content(r)
    return m


def body(r):
    roll = r.random()
    if roll < 0.05:
        return ""
    if roll < 0.1:
        return "{not json" + rand_str(r, 5)
    if roll < 0.15:
        return json.dumps([1, 2])
    b = {}
    if r.random() < 0.9:
        b["model"] = r.choice([rand_str(r, 8), None, 3])
    if r.random() < 0.95:
        b["messages"] = [message(r) for _ in range(r.randint(0, 5))] if r.random() < 0.95 else "x"
    if r.random() < 0.4:
        b["metadata"] = r.choice([{"complexity": r.choice(["low", "high", 2, None])}, {}, "m"])
    return json.dumps(b, ensure_ascii=r.random() < 0.5)


def gen_timing_describe(r):
    out = []
    for n in range(N):
        b = body(r)
        req = httpx.Request("POST", "https://gw.test/v1/chat/completions", content=b.encode())
        out.append(case(AREA, "timing-describe", n, "derive", "json", {"body": b},
                        tp._describe_request(req)))
    return out


def timing_header(r):
    roll = r.random()
    if roll < 0.2:
        return None
    if roll < 0.3:
        return r.choice(["", "not json", "[1]", "3"])
    phases = {rand_key(r): r.choice([r.randint(0, 5000), nonintegral_float(r), rand_str(r, 3), None,
                                     True, [1]]) for _ in range(r.randint(0, 5))}
    return json.dumps(phases)


def usage_body(r):
    roll = r.random()
    if roll < 0.1:
        return r.choice(["", "nope", "[]", "null"])
    u = {}
    for k in ("prompt_tokens", "completion_tokens"):
        if r.random() < 0.8:
            u[k] = r.choice([r.randint(0, 10**6), r.randint(0, 10**6), nonintegral_float(r), "7", None])
    if r.random() < 0.5:
        u["completion_tokens_details"] = r.choice(
            [{"reasoning_tokens": r.choice([r.randint(0, 9999), None, "1"])}, None, {}])
    return json.dumps(r.choice([{"usage": u}, {"usage": None}, {}]))


ROUTER = list(tp._ROUTER_HEADERS.values())
HEADER_CHARS = "abcXYZ019@:,._-/"


def gen_timing_parse(r):
    out = []
    for n in range(N):
        headers = {h: "".join(r.choice(HEADER_CHARS) for _ in range(r.randint(1, 12)))
                   for h in ROUTER if r.random() < 0.4}
        inp = {"timing_header": timing_header(r), "usage_body": usage_body(r), "headers": headers}
        resp = httpx.Response(200, headers=headers, content=inp["usage_body"].encode())
        expected = {
            "timing": tp._parse_timing(inp["timing_header"]),
            "usage": tp._parse_usage(resp),
            "routing": tp._parse_routing(resp.headers),
        }
        out.append(case(AREA, "timing-parse", n, "derive", "json", inp, expected))
    return out


GENERATORS = {
    "request-openai": gen_request_openai,
    "request-gemini": gen_request_gemini,
    "request-gateway": gen_request_gateway,
    "timing-describe": gen_timing_describe,
    "timing-parse": gen_timing_parse,
}


def main() -> None:
    run(GENERATORS, OUT, AREA)


if __name__ == "__main__":
    main()
