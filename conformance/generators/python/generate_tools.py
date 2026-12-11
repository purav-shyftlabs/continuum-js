"""Generate conformance/fixtures/tools/*.json from the real continuum.tools (spec 04 section 3, 04-WP1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_tools.py

tool-digest        _tool_digest (raw and cleaned) and _clean_tool over generated tools with hidden
                   characters, non-ASCII and astral keys, nested schemas and non-integral floats
naming             sanitize_name_component / build_namespaced_tool_name over generated names
normalize-schema   normalize_schema_for_llm (strict and not) over generated schema trees
validate-arguments validate_arguments_against_schema -> None or the ToolArgumentError message
artifact-to-dict   MCPToolArtifact.from_dict(...).to_dict() (timestamps with offsets, Z, naive)
context-state      ToolContextState set ops -> to_dict (sensitive masking), to_prompt_context,
                   clear_run_scoped; and from_dict of Python-written data
pin-file           (04-WP2) snapshot_tool_digests per server -> save_pins file bytes -> load_pins
load-pins          (04-WP2) load_pins over generated file texts (versions, malformed shapes, corrupt)
exact-numbers      _tool_digest / snapshot_tool_digests / save_pins over tools/list wire text with
                   integral floats and ints beyond 2**53, and load_pins of that file (sometimes
                   BOM-prefixed, which json.loads rejects)
catalog-review     (04-WP2) format_tool_catalog, diff_catalogs (+ hidden_char_delta) and
                   format_catalog_diff over generated approved/current catalogues
extract-mcp-content (04-WP4) MCPUtil._extract_mcp_content and model_dump(mode="json") over generated
                   content items (nested JSON text, widgets, resources, links, plain dicts)
"""

from __future__ import annotations

import copy
import json
import logging
import random

from _common import FIXTURES, case, error, rand_iso, run
from generate_pycompat import SPECIAL, nonintegral_float, rand_key, rand_scalar, rand_str, rand_value
from mcp.types import Tool

from continuum.tools import schema as schema_module
from continuum.tools.mcp import _clean_tool, _tool_digest
from continuum.tools.schema import normalize_schema_for_llm, validate_arguments_against_schema
from continuum.tools.types import MCPToolArtifact, ToolContextState
from continuum.tools.util import build_namespaced_tool_name, sanitize_name_component

OUT = FIXTURES
N = 200
AREA = "tools"

HIDDEN = ["\u200b", "\u200f", "\u202e", "\u2060", "\u2066", "\ufeff", "\ufe0f", "\x00", "\x07",
          "\x1b", "\x7f", "\x85", "\x9f", "\U000e0001", "\U000e0041", "\U000e007f", "\U000e0100"]
KEEP = ["\t", "\n", "\r", "é", "中", "😀", "\U0001d518", "\uff5e", "\U00010400", "\ufffd"]


def hidden_str(r: random.Random, max_len: int = 16) -> str:
    """Text that often carries invisible characters between visible ones."""
    out = []
    for _ in range(r.randint(0, max_len)):
        roll = r.random()
        out.append(r.choice(HIDDEN) if roll < 0.25 else r.choice(KEEP) if roll < 0.4 else rand_str(r, 2))
    return "".join(out)


def schema_value(r: random.Random, depth: int = 0):
    """A JSON value as it appears inside a tool schema (no integral floats)."""
    roll = r.random()
    if depth >= 3 or roll < 0.4:
        return r.choice([hidden_str(r), r.randint(-1000, 1000), nonintegral_float(r), True, False, None])
    if roll < 0.6:
        return [schema_value(r, depth + 1) for _ in range(r.randint(0, 3))]
    return {(hidden_str(r, 4) if r.random() < 0.5 else rand_key(r)): schema_value(r, depth + 1)
            for _ in range(r.randint(0, 4))}


def gen_tool_digest(r):
    cases = []
    for i in range(N):
        description = r.choice([None, "", hidden_str(r, 40), rand_str(r, 30)])
        schema = r.choice([
            {},
            {"type": "object", "properties": {rand_key(r): schema_value(r, 1) for _ in range(r.randint(0, 4))}},
            {hidden_str(r, 4): schema_value(r, 1) for _ in range(r.randint(1, 4))},
        ])
        tool = Tool(name="t", description=description, inputSchema=schema)
        cleaned = _clean_tool(tool)
        expected = {
            "raw": _tool_digest(tool),
            "effective": _tool_digest(cleaned),
            "cleaned": {"description": cleaned.description, "inputSchema": cleaned.inputSchema},
            "unchanged": cleaned is tool,
        }
        cases.append(case(AREA, "tool-digest", i, "derive", "json-ordered",
                          {"description": description, "inputSchema": schema}, expected))
    return cases


NAME_PARTS = ["sse: ", "stdio: ", "streamable_http: ", "https://", "mcp.example.com", "/v2/mcp", "_",
              "__", "-", ":", "weather", "a" * 30, "é", "😀", " ", "..", "x" * 64]


def rand_name(r: random.Random) -> str:
    return "".join(r.choice(NAME_PARTS) if r.random() < 0.6 else rand_str(r, 4)
                   for _ in range(r.randint(0, 6)))


def gen_naming(r):
    cases = []
    for i in range(N):
        server = rand_name(r)
        tool = r.choice([rand_name(r), "read_file", "t" * r.randint(1, 70), rand_str(r, 8)])
        expected = {"sanitized": sanitize_name_component(server),
                    "key": build_namespaced_tool_name(server, tool)}
        cases.append(case(AREA, "naming", i, "derive", "json-ordered",
                          {"server": server, "tool": tool}, expected))
    return cases


TYPES = ["object", "array", "string", "integer", "number", "boolean", "null", None, ["array", "null"]]


def rand_schema(r: random.Random, depth: int = 0) -> dict:
    node: dict = {}
    t = r.choice(TYPES)
    if t is not None and r.random() < 0.8:
        node["type"] = t
    if r.random() < 0.3:
        node["description"] = rand_str(r, 8)
    leaf = depth >= 3
    roll = r.random()
    if not leaf and roll < 0.35:
        node["properties"] = {rand_key(r): rand_schema(r, depth + 1) for _ in range(r.randint(0, 3))}
        if r.random() < 0.3:
            node["required"] = list(node["properties"])[: r.randint(0, 2)]
        if r.random() < 0.3:
            node["additionalProperties"] = r.choice([True, False, rand_schema(r, depth + 1)])
        if r.random() < 0.15:
            node["patternProperties"] = {"^x": rand_schema(r, depth + 1), "^y": r.choice([True, 3])}
    elif not leaf and roll < 0.6:
        node["items"] = r.choice([{}, rand_schema(r, depth + 1), [rand_schema(r, depth + 1), 7]])
        if r.random() < 0.2:
            node["additionalItems"] = rand_schema(r, depth + 1)
        if r.random() < 0.2:
            node["contains"] = rand_schema(r, depth + 1)
    elif not leaf and roll < 0.75:
        kw = r.choice(["anyOf", "oneOf", "allOf", "not", "if", "then", "else"])
        sub = [rand_schema(r, depth + 1) for _ in range(r.randint(0, 3))] + ([5] if r.random() < 0.2 else [])
        node[kw] = sub if kw in ("anyOf", "oneOf", "allOf") else rand_schema(r, depth + 1)
    elif roll < 0.85:
        node["enum"] = [rand_value(r, 2) for _ in range(r.randint(1, 3))]
    return node


# DEFAULT_ARRAY_ITEMS.copy() is shallow, so normalising an injected default mutates the module
# constant's inner dicts: after one strict call every later call in the process emits
# "additionalProperties": false inside the default's {"type": "object"}. The TS port deep-copies, so
# the cases pin fresh-process output by restoring the constant before each one.
PRISTINE_ARRAY_ITEMS = copy.deepcopy(schema_module.DEFAULT_ARRAY_ITEMS)


def gen_normalize_schema(r):
    cases = []
    for i in range(N):
        schema = rand_schema(r)
        strict = r.random() < 0.5
        schema_module.DEFAULT_ARRAY_ITEMS = copy.deepcopy(PRISTINE_ARRAY_ITEMS)
        try:
            expected = normalize_schema_for_llm(schema, strict=strict)
        except Exception as e:  # e.g. non-dict properties in strict mode
            expected = error(e)
        cases.append(case(AREA, "normalize-schema", i, "derive", "json-ordered",
                          {"schema": schema, "strict": strict}, expected))
    return cases


VALUE_TYPES = ["string", "integer", "number", "boolean", "array", "object", "null", "uuid"]


def json_value(r: random.Random):
    return r.choice([rand_str(r, 6), r.randint(-50, 50), nonintegral_float(r), True, False, None,
                     [r.randint(0, 3), True], {"k": 1}, [], {}, 1, 0])


def gen_validate_arguments(r):
    cases = []
    for i in range(N):
        names = list(dict.fromkeys(rand_key(r) for _ in range(r.randint(0, 4))))
        props = {}
        for n in names:
            roll = r.random()
            if roll < 0.15:
                props[n] = {}
            elif roll < 0.3:
                props[n] = {"enum": [json_value(r) for _ in range(r.randint(1, 3))]}
            else:
                t = r.choice(VALUE_TYPES) if r.random() < 0.8 else r.sample(VALUE_TYPES, 2)
                props[n] = {"type": t}
                if r.random() < 0.2:
                    props[n]["enum"] = [json_value(r) for _ in range(2)]
        schema: dict = {"type": "object"}
        if r.random() < 0.85:
            schema["properties"] = props
        if names and r.random() < 0.6:
            schema["required"] = r.sample(names, r.randint(1, len(names)))
        if r.random() < 0.2:
            schema["additionalProperties"] = r.choice([True, False, 1])
        args = {n: json_value(r) for n in names if r.random() < 0.8}
        if r.random() < 0.2:
            args[rand_key(r)] = json_value(r)
        if r.random() < 0.08:
            args = json_value(r)
        tool_name = rand_str(r, 6)
        try:
            expected = validate_arguments_against_schema(schema, args, tool_name=tool_name)
        except Exception as e:
            expected = error(e)
        cases.append(case(AREA, "validate-arguments", i, "evaluate", "json",
                          {"schema": schema, "arguments": args, "tool_name": tool_name}, expected))
    return cases


def gen_artifact_to_dict(r):
    cases = []
    for i in range(N):
        data = {"tool_name": rand_str(r, 8), "server_name": rand_str(r, 8), "timestamp": rand_iso(r)}
        for key, make in (
            ("meta", lambda: {r.choice(["openai/outputTemplate", "openai/widgetAccessible", rand_key(r)]):
                              rand_value(r, 2) for _ in range(r.randint(0, 3))}),
            ("structured_content", lambda: {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))}),
            ("text_content", lambda: rand_str(r, 20)),
            ("raw_content", lambda: [{"type": "text", "text": rand_str(r, 8)}]),
            ("is_error", lambda: r.random() < 0.5),
            ("latency_ms", lambda: r.choice([nonintegral_float(r), r.randint(0, 5000)])),
        ):
            if r.random() < 0.7:
                data[key] = make()
        artifact = MCPToolArtifact.from_dict(data)
        expected = {"to_dict": artifact.to_dict(), "has_widget": artifact.has_widget(),
                    "widget_template": artifact.get_widget_template()}
        cases.append(case(AREA, "artifact-to-dict", i, "roundtrip", "json-ordered", data, expected))
    return cases


NAMESPACES = ["shop", "orders", "auth", "é-ns"]
VAR_NAMES = ["session_id", "token", "user_id", "cart", "auth_token", "note"]


def state_value(r: random.Random):
    roll = r.random()
    if roll < 0.5:
        return rand_str(r, r.choice([3, 4, 5, 30, 70]))
    if roll < 0.6:
        return "".join(r.choice(SPECIAL) for _ in range(r.randint(40, 60)))  # astral: code-point slicing
    return rand_value(r, 1)


def gen_context_state(r):
    cases = []
    for i in range(N):
        state = ToolContextState()
        ops = []
        for _ in range(r.randint(0, 8)):
            op = [r.choice(NAMESPACES), r.choice(VAR_NAMES), state_value(r), r.choice(["session", "run"]),
                  r.random() < 0.4]
            ops.append(op)
            state.set(*op)
        exclude = r.sample(NAMESPACES, r.randint(0, 2))
        # deepcopy: to_dict shares the metadata dict, which clear_run_scoped then mutates.
        expected = {
            "to_dict": copy.deepcopy(state.to_dict()),
            "prompt": state.to_prompt_context(),
            "prompt_excluding": state.to_prompt_context(exclude_namespaces=set(exclude)),
            "is_empty": state.is_empty(),
        }
        # Python-written session data read back (no copy, masks re-applied on the way out).
        restored = ToolContextState.from_dict(copy.deepcopy(state.to_dict()))
        expected["from_dict_to_dict"] = copy.deepcopy(restored.to_dict())
        state.clear_run_scoped()
        expected["after_clear_run"] = state.to_dict()
        cases.append(case(AREA, "context-state", i, "roundtrip", "json-ordered",
                          {"ops": ops, "exclude": exclude}, expected))
    return cases


# --- pinning (04-WP2) ------------------------------------------------------------------------------

LINE_BREAKS = ["\n", "\r\n", "\r", "\x0b", "\x0c", "\x1c", "\x85", "\u2028"]
N_PIN = 100  # the pinning cases are large; 100 keep the fixtures small
TOOL_NAMES = ["a", "b", "get_weather", "lookup", "x" * 40, "delete_user", "é_tool"]


def review_text(r: random.Random) -> str:
    """Multi-line prose with exotic line breaks and invisible characters (the injection shapes)."""
    return "".join(hidden_str(r, 6) + (r.choice(LINE_BREAKS) if r.random() < 0.4 else "")
                   for _ in range(r.randint(0, 4)))


def review_schema(r: random.Random, depth: int = 0) -> dict:
    node: dict = {"type": r.choice(["object", "string", "integer", "array"])}
    if r.random() < 0.6:
        node["description"] = review_text(r)
    if depth < 2 and r.random() < 0.6:
        node["properties"] = {rand_key(r): review_schema(r, depth + 1) for _ in range(r.randint(0, 3))}
    if depth < 2 and r.random() < 0.2:
        node["items"] = review_schema(r, depth + 1)
    if r.random() < 0.15:
        node["anyOf"] = [review_schema(r, 2), r.choice([nonintegral_float(r), "x", None])]
    return node


def review_tool(r: random.Random, name: str) -> dict:
    return {"name": name,
            "description": r.choice([None, "", review_text(r), rand_str(r, 20)]),
            "inputSchema": r.choice([{}, review_schema(r)])}


def _mcp_tools(tools: list[dict]) -> list[Tool]:
    return [Tool(**t) for t in tools]


def _catalogue(r: random.Random) -> list[dict]:
    return [review_tool(r, n) for n in r.sample(TOOL_NAMES, r.randint(0, 4))]


def gen_pin_file(r):
    import tempfile
    from pathlib import Path

    from continuum.tools.pinning import load_pins, save_pins, snapshot_tool_digests

    cases = []
    for i in range(N_PIN):
        servers = {r.choice([rand_key(r), hidden_str(r, 6) + "x", "streamable_http: http://h:1/mcp"]):
                   _catalogue(r) for _ in range(r.randint(0, 3))}
        pins = {name: snapshot_tool_digests(name, _mcp_tools(tools)) for name, tools in servers.items()}
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "tool-pins.json"
            save_pins(path, pins)
            text = path.read_text(encoding="utf-8")
            loaded = load_pins(path)
        cases.append(case(AREA, "pin-file", i, "roundtrip", "json", {"servers": servers},
                          {"pins": pins, "file": text, "loaded": loaded}))
    return cases


def _pin_file_text(r: random.Random) -> str:
    roll = r.random()
    if roll < 0.1:
        return r.choice(["{not json", "", "[1, 2]", "null", "\"s\"", "{\"version\": 1, \"servers\""])
    payload: dict = {}
    if r.random() < 0.9:
        payload["version"] = 1 if r.random() < 0.6 else r.choice([True, 2, 0, None, "1", 1.0])
    entry = lambda: r.choice([{"raw": "d", "description": rand_str(r, 6)}, "entry", 3, [], None])  # noqa: E731
    server = lambda: r.choice([{rand_key(r): entry() for _ in range(r.randint(0, 3))}, [], "srv", None])  # noqa: E731
    roll = r.random()
    if roll < 0.8:
        payload["servers"] = {rand_key(r): server() for _ in range(r.randint(0, 3))}
    elif roll < 0.9:
        payload["servers"] = r.choice([[], "x", None])
    return json.dumps(payload, indent=r.choice([None, 2]), ensure_ascii=r.random() < 0.5)


def gen_load_pins(r):
    import tempfile
    from pathlib import Path

    from continuum.tools import pinning

    cases = []
    for i in range(N):
        text = _pin_file_text(r)
        warned: list[tuple] = []
        # Record the warning calls directly: generation runs with logging disabled.
        original = pinning.logger.warning
        pinning.logger.warning = lambda *args, **kwargs: warned.append(args)
        try:
            with tempfile.TemporaryDirectory() as d:
                path = Path(d) / "tool-pins.json"
                path.write_text(text, encoding="utf-8")
                loaded = pinning.load_pins(path)
        finally:
            pinning.logger.warning = original
        cases.append(case(AREA, "load-pins", i, "evaluate", "json", {"text": text},
                          {"pins": loaded, "warned": bool(warned)}))
    return cases


def _exact_number(r: random.Random):
    """A number JS JSON.parse cannot keep: integral floats, ints beyond 2**53 (and controls)."""
    return r.choice([
        float(r.randint(-10**6, 10**6)), 0.0, -0.0, 1e16, 1e22, -1.5e300, float(2**60),
        2**53 + r.randint(1, 10**6), r.choice([1, -1]) * r.randint(2**64, 2**70),
        nonintegral_float(r), r.randint(-1000, 1000),
    ])


def gen_exact_numbers(r):
    import tempfile
    from pathlib import Path

    from continuum.tools.pinning import load_pins, save_pins, snapshot_tool_digests

    cases = []
    for i in range(N_PIN):
        props = {rand_key(r): {"type": "number",
                               **{k: _exact_number(r) for k in r.sample(["default", "minimum", "maximum"], 2)},
                               "enum": [_exact_number(r) for _ in range(r.randint(0, 3))],
                               "description": hidden_str(r, 6)}
                 for _ in range(r.randint(1, 3))}
        tool_text = json.dumps({"name": "set_temp", "description": hidden_str(r, 20),
                                "inputSchema": {"type": "object", "properties": props}},
                               ensure_ascii=r.random() < 0.5)
        tool = Tool.model_validate_json(tool_text)
        bom = r.random() < 0.3
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "tool-pins.json"
            save_pins(path, {"thermo": snapshot_tool_digests("thermo", [tool])})
            file = path.read_text(encoding="utf-8")
            if bom:
                path.write_bytes(b"\xef\xbb\xbf" + file.encode("utf-8"))
            loaded = load_pins(path)
            save_pins(path, loaded)
            resaved = path.read_text(encoding="utf-8")
        cases.append(case(AREA, "exact-numbers", i, "derive", "json",
                          {"tool_text": tool_text, "bom": bom},
                          {"raw": _tool_digest(tool), "effective": _tool_digest(_clean_tool(tool)),
                           "file": file, "loaded_servers": sorted(loaded), "resaved": resaved}))
    return cases


def gen_catalog_review(r):
    from continuum.tools.pinning import (
        diff_catalogs,
        format_catalog_diff,
        format_tool_catalog,
        snapshot_tool_digests,
    )

    cases = []
    for i in range(N_PIN):
        server = r.choice(["srv", "clinic", "sse: https://db.internal.example.com/mcp", rand_key(r),
                           "my server's"])
        approved = _catalogue(r)
        # The current catalogue mostly re-serves the approved tools, some edited.
        current = [t if r.random() < 0.5 else review_tool(r, t["name"]) for t in approved
                   if r.random() < 0.85] + _catalogue(r)[:1]
        current = list({t["name"]: t for t in current}.values())
        pin_path = r.choice([None, "tool-pins.json", "tool trust/pins.json", "a'b/p.json"])
        diffs = diff_catalogs(snapshot_tool_digests(server, _mcp_tools(approved)),
                              snapshot_tool_digests(server, _mcp_tools(current)))
        expected = {
            "catalog": format_tool_catalog(server, _mcp_tools(current)),
            "diffs": [[d.name, d.status, d.hidden_char_delta] for d in diffs],
            "diff_text": format_catalog_diff(server, diffs, pin_path=pin_path),
        }
        cases.append(case(AREA, "catalog-review", i, "derive", "json-ordered",
                          {"server": server, "approved": approved, "current": current,
                           "pin_path": pin_path}, expected))
    return cases


URIS = ["file:///srv/data/report.txt", "https://example.com/a/b", "resource://catalog/items"]


def _json_text(r: random.Random) -> str:
    """A text field as MCP servers return it: plain text, JSON, or JSON-wrapped content items."""
    roll = r.random()
    if roll < 0.2:
        return rand_str(r, 16)
    if roll < 0.3:
        return ""
    if roll < 0.45:
        return json.dumps(rand_value(r, 1))  # scalars: str(parsed)
    if roll < 0.6:
        return json.dumps({rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))},
                          ensure_ascii=r.random() < 0.5)
    inner = []
    for _ in range(r.randint(0, 4)):
        k = r.random()
        if k < 0.3:
            text = json.dumps({rand_key(r): rand_value(r, 1)}) if r.random() < 0.5 else rand_str(r, 8)
            inner.append({"type": "text", "text": text})
        elif k < 0.4:
            inner.append({"type": "text", "text": ""})
        elif k < 0.55:
            inner.append({"type": r.choice(["widget", "ui"]), "html": rand_str(r, 6)})
        elif k < 0.75:
            inner.append({"type": r.choice(["image", "custom"]), rand_key(r): rand_value(r, 1)})
        else:
            inner.append(rand_scalar(r))
    return json.dumps(inner)


def _content_item(r: random.Random) -> dict:
    """An MCP content item as the TS SDK delivers it (plain object, `_meta` key)."""
    roll = r.random()
    if roll < 0.5:
        item = {"type": "text", "text": _json_text(r)}
    elif roll < 0.6:
        item = {"type": r.choice(["image", "audio"]), "data": "aGVsbG8=", "mimeType": "image/png"}
    elif roll < 0.7:
        res = {"uri": r.choice(URIS), "text": rand_str(r, 8)}
        if r.random() < 0.3:
            res = {"uri": r.choice(URIS), "blob": "aGVsbG8="}
        if r.random() < 0.5:
            res["mimeType"] = "text/plain"
        item = {"type": "resource", "resource": res}
    elif roll < 0.8:
        item = {"type": "resource_link", "name": rand_str(r, 6), "uri": r.choice(URIS)}
        if r.random() < 0.5:
            item["description"] = rand_str(r, 8)
        if r.random() < 0.3:
            item["icons"] = [{"src": "https://example.com/i.png"}]
    else:  # not an MCP model: Python passes the plain dict through untouched
        kind = r.choice(["widget", "ui", "custom", "embedded"])
        item = {"type": kind, rand_key(r): rand_value(r, 1)}
        if kind == "embedded" and r.random() < 0.7:
            item[r.choice(["data", "resource"])] = r.choice([{}, {rand_key(r): rand_value(r, 1)}, []])
        return item
    if r.random() < 0.3:
        item["annotations"] = {"audience": r.choice([["user"], ["assistant", "user"]])}
        if r.random() < 0.5:
            item["annotations"]["priority"] = r.choice([0.25, 0.5, 0.75])
    if r.random() < 0.3:
        item["_meta"] = {rand_key(r): rand_value(r, 1)}
    if r.random() < 0.2:
        item[rand_key(r) + "_x"] = rand_value(r, 1)  # extra key (pydantic extra="allow")
    return item


def _mcp_content(item: dict):
    from mcp.types import ContentBlock
    from pydantic import TypeAdapter

    if item["type"] in ("widget", "ui", "custom", "embedded"):
        return item
    return TypeAdapter(ContentBlock).validate_python(item)


def gen_extract_mcp_content(r):
    from continuum.tools.util import MCPUtil

    cases = []
    for i in range(N):
        items = [_content_item(r) for _ in range(r.choice([0, 1, 1, 2, 3]))]
        models = [_mcp_content(copy.deepcopy(it)) for it in items]
        expected = {
            "text": MCPUtil._extract_mcp_content(models),
            "dumped": [m.model_dump(mode="json") if hasattr(m, "model_dump") else m for m in models],
        }
        cases.append(case(AREA, "extract-mcp-content", i, "derive", "json-ordered",
                          {"items": items}, expected))
    return cases


GENERATORS = {
    "tool-digest": gen_tool_digest,
    "naming": gen_naming,
    "normalize-schema": gen_normalize_schema,
    "validate-arguments": gen_validate_arguments,
    "artifact-to-dict": gen_artifact_to_dict,
    "context-state": gen_context_state,
    "pin-file": gen_pin_file,
    "load-pins": gen_load_pins,
    "exact-numbers": gen_exact_numbers,
    "catalog-review": gen_catalog_review,
    "extract-mcp-content": gen_extract_mcp_content,
}


def main() -> None:
    logging.disable(logging.WARNING)  # build_namespaced_tool_name warns on over-long tool names
    try:
        run(GENERATORS, OUT, AREA)
    finally:
        logging.disable(logging.NOTSET)


if __name__ == "__main__":
    import sys

    sys.dont_write_bytecode = True
    main()
