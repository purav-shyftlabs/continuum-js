"""Generate conformance/fixtures/headroom/*.json from the real continuum.llm.headroom (spec 03 WP6).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_headroom.py

retrieve-tool             RETRIEVE_TOOL, the reserved tool definition (byte-identical JSON)
scan-marker-hashes        sorted(_scan_marker_hashes(messages)) over generated content of any shape
                          (strings with and without CCR markers, blocks, dicts, scalars, None)
compact-messages          _compact_messages(messages), the DEBUG payload preview (lengths in code
                          points, the 220-char cut, tool call names, tool_call_id)
unissued-retrieve         HeadroomCompressor.resolve_retrieve(hash) for a hash never issued: the
                          refusal text with Python's repr() of arbitrary strings
restore-retrieve-results  HeadroomCompressor._restore_retrieve_results(original, compressed): retrieve
                          results restored by tool_call_id, other messages untouched
"""

from __future__ import annotations

import asyncio
import copy

from _common import FIXTURES, case, run
from generate_pycompat import rand_str, rand_value

from continuum.llm.headroom.client import _compact_messages
from continuum.llm.headroom.compressor import (
    RETRIEVE_TOOL,
    RETRIEVE_TOOL_NAME,
    HeadroomCompressor,
    _scan_marker_hashes,
)

OUT = FIXTURES
N = 200
ROLES = ["system", "user", "assistant", "tool", "?"]
HEX = "0123456789abcdef"


def rand_hash(r, n=24):
    return "".join(r.choice(HEX) for _ in range(n))


def marker_text(r):
    parts = []
    for _ in range(r.randint(0, 3)):
        roll = r.random()
        if roll < 0.5:
            parts.append(f"[{r.randint(1, 9999)} lines compressed to {r.randint(1, 9)}. "
                         f"Retrieve more: hash={rand_hash(r)}]")
        elif roll < 0.7:
            parts.append(f"hash={rand_hash(r, r.choice([12, 23, 30]))}")  # wrong length or longer
        elif roll < 0.8:
            parts.append(f"hash={rand_hash(r).upper()}")  # upper-case hex never matches
        else:
            parts.append(rand_str(r, 30))
    return rand_str(r, 8).join(parts)


def content(r):
    roll = r.random()
    if roll < 0.45:
        return marker_text(r)
    if roll < 0.6:
        return [{"type": "text", "text": marker_text(r)} for _ in range(r.randint(0, 2))]
    if roll < 0.7:
        return {"nested": marker_text(r)}
    if roll < 0.8:
        return rand_str(r, 300) + ("\n" * r.randint(0, 3)) + rand_str(r, 40)
    if roll < 0.9:
        return None
    return rand_value(r)


def tool_call(r):
    roll = r.random()
    if roll < 0.1:
        return rand_value(r)  # not a dict: skipped
    tc = {"id": rand_str(r, 6), "type": "function"}
    roll = r.random()
    if roll < 0.7:
        tc["function"] = {"name": r.choice([RETRIEVE_TOOL_NAME, rand_str(r, 10)]), "arguments": "{}"}
    elif roll < 0.8:
        tc["function"] = None
    elif roll < 0.9:
        tc["function"] = {"arguments": "{}"}
    return tc


def message(r):
    m = {}
    if r.random() < 0.95:
        m["role"] = r.choice(ROLES)
    if r.random() < 0.9:
        m["content"] = content(r)
    if r.random() < 0.3:
        m["tool_calls"] = [tool_call(r) for _ in range(r.randint(0, 3))]
    if r.random() < 0.3:
        m["tool_call_id"] = r.choice(["", rand_str(r, 6)])
    return m


def messages(r):
    return [message(r) for _ in range(r.randint(0, 5))]


def gen_retrieve_tool(r):
    return [case("headroom", "retrieve-tool", 0, "encode", "json-ordered", {}, RETRIEVE_TOOL)]


def gen_scan(r):
    out = []
    for n in range(N):
        msgs = messages(r)
        out.append(case("headroom", "scan-marker-hashes", n, "derive", "json", msgs,
                        sorted(_scan_marker_hashes(msgs))))
    return out


def gen_compact(r):
    out = []
    for n in range(N):
        msgs = messages(r)
        out.append(case("headroom", "compact-messages", n, "derive", "bytes", msgs, _compact_messages(msgs)))
    return out


def gen_unissued(r):
    out = []
    for n in range(N):
        h = rand_hash(r) if r.random() < 0.3 else rand_str(r, 30)
        comp = HeadroomCompressor(client=None, fail_open=True)
        out.append(case("headroom", "unissued-retrieve", n, "derive", "bytes", {"hash": h},
                        asyncio.run(comp.resolve_retrieve(h))))
    return out


def conversation(r):
    """Assistant retrieve calls, their tool results, and a sidecar-style compressed copy."""
    original = []
    ids = [f"c{i}" for i in range(r.randint(1, 4))]
    for i in ids:
        name = RETRIEVE_TOOL_NAME if r.random() < 0.6 else rand_str(r, 8)
        original.append({"role": "assistant", "content": None,
                         "tool_calls": [{"id": i, "type": "function",
                                         "function": {"name": name, "arguments": "{}"}}]})
        original.append({"role": "tool", "tool_call_id": i, "content": content(r)})
    if r.random() < 0.3:
        original.append({"role": "user", "content": rand_str(r, 20)})
    compressed = copy.deepcopy(original)
    for m in compressed:
        if m.get("role") == "tool" and r.random() < 0.7:
            m["content"] = r.choice([f"[{r.randint(1, 99)} lines compressed]", rand_str(r, 10)])
    r.shuffle(compressed)  # the restore is keyed by tool_call_id, not position
    if compressed and r.random() < 0.2:
        compressed.pop()
    return original, compressed


def gen_restore(r):
    out = []
    for n in range(N // 2):
        original, compressed = conversation(r)
        result = HeadroomCompressor._restore_retrieve_results(original, copy.deepcopy(compressed))
        out.append(case("headroom", "restore-retrieve-results", n, "derive", "json-ordered",
                        {"original": original, "compressed": compressed}, result))
    return out


GENERATORS = {
    "retrieve-tool": gen_retrieve_tool,
    "scan-marker-hashes": gen_scan,
    "compact-messages": gen_compact,
    "unissued-retrieve": gen_unissued,
    "restore-retrieve-results": gen_restore,
}


def main() -> None:
    run(GENERATORS, OUT, "headroom")


if __name__ == "__main__":
    main()
