"""Generate conformance/fixtures/tool-attention/*.json from the real continuum.tools.tool_attention
(spec 04 section 3 item 10: the Phase 1 summary message and the routing rules).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_tool_attention.py

tool-summary  _tool_summary over generated tool dicts (None/missing description and parameters,
              property types that are str/list/None/missing) -> [name, summary] (the Milvus text)
summary-text  _build_summary_text over generated tool lists -> the Phase 1 system message content
user-query    _extract_user_query over generated message lists (str/list/None content)
route         ToolAttentionRouter.route with a registry whose search returns generated names ->
              the promoted tool names (input order), the promoted set (sorted) and the k searched
"""

from __future__ import annotations

from _common import FIXTURES, case, run
from generate_pycompat import rand_str

from continuum.tools.tool_attention.config import ToolAttentionConfig
from continuum.tools.tool_attention.registry import _tool_summary
from continuum.tools.tool_attention.router import (
    ToolAttentionRouter,
    _build_summary_text,
    _extract_user_query,
    _tool_name,
)

OUT = FIXTURES
N = 200
AREA = "tool-attention"
NAMES = ["search", "think", "continuum_headroom_retrieve", "handoff_to_billing", "handoff_to_",
         "transfer_to_billing", "shop__search", "fs__read_file", "get_cart", "checkout", "é工具",
         "Handoff_to_x", "\U0001d400tool", ""]


def name(r):
    return r.choice(NAMES) if r.random() < 0.7 else rand_str(r, 8)


def tool(r) -> dict:
    fn: dict = {"name": name(r)}
    if r.random() < 0.85:
        fn["description"] = None if r.random() < 0.1 else rand_str(r, 10)
    roll = r.random()
    if roll < 0.1:
        fn["parameters"] = None
    elif roll < 0.8:
        props = {}
        for _ in range(r.randint(0, 3)):
            p = {}
            kind = r.random()
            if kind < 0.6:
                p["type"] = r.choice(["string", "integer", "object", "array", rand_str(r, 4)])
            elif kind < 0.75:
                p["type"] = ["string", "null"]
            elif kind < 0.85:
                p["type"] = None
            props["p_" + rand_str(r, 5)] = p
        fn["parameters"] = {"type": "object", "properties": props}
    return {"type": "function", "function": fn}


def message(r) -> dict:
    role = r.choice(["user", "user", "assistant", "system", "tool"])
    roll = r.random()
    if roll < 0.55:
        content = rand_str(r, 10)
    elif roll < 0.85:
        content = [r.choice([{"type": "text", "text": rand_str(r, 6)}, {"type": "image_url"},
                             {"type": "text"}, "raw"]) for _ in range(r.randint(0, 3))]
    else:
        content = None
    return {"role": role, "content": content} if r.random() < 0.95 else {"role": role}


def gen_summary(r):
    return [case(AREA, "tool-summary", n, "encode", "json", t, list(_tool_summary(t)))
            for n, t in ((n, tool(r)) for n in range(N))]


def gen_summary_text(r):
    out = []
    for n in range(N):
        tools = [tool(r) for _ in range(r.randint(0, 6))]
        out.append(case(AREA, "summary-text", n, "encode", "bytes", tools, _build_summary_text(tools)))
    return out


def gen_user_query(r):
    out = []
    for n in range(N):
        msgs = [message(r) for _ in range(r.randint(0, 4))]
        out.append(case(AREA, "user-query", n, "encode", "bytes", msgs, _extract_user_query(msgs)))
    return out


class _Registry:
    ready = True

    def __init__(self, hits):
        self.hits, self.k = hits, None

    def search(self, query, k):
        self.k = k
        return self.hits


def route_case(inp: dict) -> dict:
    """Route one generated case (also the Python runner's adapter)."""
    router = ToolAttentionRouter(ToolAttentionConfig(
        k=inp["k"], min_tools=inp["min_tools"], always_promote=list(inp["always_promote"])))
    router._initialized = True
    router._registry = _Registry(inp["hits"])
    meta: dict = {}
    result = router.route([{"role": "user", "content": inp["query"]}], inp["tools"],
                          type("Ctx", (), {"metadata": meta})())
    return {
        "result": None if result is None else [_tool_name(t) for t in result],
        "promoted": sorted(meta["promoted_tools"]) if "promoted_tools" in meta else None,
        "searched_k": router._registry.k,
    }


def gen_route(r):
    out = []
    for n in range(N):
        tools = [tool(r) for _ in range(r.randint(0, 12))]
        live = [_tool_name(t) for t in tools]
        pool = live + [name(r) for _ in range(3)]
        inp = {
            "tools": tools,
            "query": rand_str(r, 6) if r.random() < 0.9 else "",
            "hits": [r.choice(pool) for _ in range(r.randint(0, 5))] if pool else [],
            "k": r.randint(1, 8),
            "min_tools": r.randint(0, 8),
            "always_promote": [r.choice(pool) for _ in range(r.randint(0, 2))] if pool else [],
        }
        out.append(case(AREA, "route", n, "encode", "json", inp, route_case(inp)))
    return out


GENERATORS = {"tool-summary": gen_summary, "summary-text": gen_summary_text,
              "user-query": gen_user_query, "route": gen_route}


def main() -> None:
    run(GENERATORS, OUT, AREA)


if __name__ == "__main__":
    main()
