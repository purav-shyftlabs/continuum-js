"""Local recording stub: provider-documented response shapes for synthetic cassettes.

Used only when no API key is available. It stands in for the network under the record-mode
transport wrapper, so the REAL Python providers build and send their requests and parse these
responses. Shapes follow the public API references:

- OpenAI Chat Completions (also Gemini's OpenAI-compatible endpoint and the gateway):
  ``chat.completion`` objects, and ``chat.completion.chunk`` SSE events ending in ``data: [DONE]``.
- Anthropic Messages: ``message`` objects, and the ``message_start`` / ``content_block_*`` /
  ``message_delta`` / ``message_stop`` SSE events.

Every response is derived from a hash of the request, so re-recording is reproducible.
"""

from __future__ import annotations

import hashlib
import json
import random
from typing import Any

Reply = tuple[int, dict[str, str], bytes]
WORDS = ["alpha", "beta", "gamma", "delta", "ok", "done", "café", "naïve", "日本", "🙂", "4", "hello", "x"]


def _rng(request: Any) -> random.Random:
    return random.Random(hashlib.sha256(request.method.encode() + str(request.url).encode() + request.content).hexdigest())


def _text(r: random.Random) -> str:
    return " ".join(r.choice(WORDS) for _ in range(r.randint(1, 8)))


def _pieces(r: random.Random, s: str) -> list[str]:
    cuts = sorted({r.randint(1, max(1, len(s) - 1)) for _ in range(r.randint(0, 3))}) if len(s) > 1 else []
    bounds = [0, *cuts, len(s)]
    return [s[a:b] for a, b in zip(bounds, bounds[1:]) if b > a] or [s]


def _args(r: random.Random, schema: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for name, prop in ((schema or {}).get("properties") or {}).items():
        t = prop.get("type") if isinstance(prop, dict) else None
        out[name] = {
            "integer": r.randint(-5, 500),
            "number": round(r.uniform(-10, 10), 3),
            "boolean": r.random() < 0.5,
        }.get(t, _text(r))
    return out


def _json(body: Any) -> Reply:
    return 200, {"content-type": "application/json"}, json.dumps(body).encode()


def _sse(events: list[tuple[str | None, Any]]) -> Reply:
    blocks = [(f"event: {name}\n" if name else "") + "data: " + (d if isinstance(d, str) else json.dumps(d)) for name, d in events]
    return 200, {"content-type": "text/event-stream"}, ("\n\n".join(blocks) + "\n\n").encode()


def _openai_tool(r: random.Random, body: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    tools, tc = body.get("tools") or [], body.get("tool_choice")
    if not tools or tc == "none" or (tc in (None, "auto") and r.random() < 0.4):
        return None
    if isinstance(tc, dict):
        name = tc["function"]["name"]
        fn = next(t["function"] for t in tools if t["function"]["name"] == name)
    else:
        fn = r.choice(tools)["function"]
    return fn["name"], _args(r, fn.get("parameters"))


def openai(request: Any) -> Reply:
    r, body = _rng(request), json.loads(request.content)
    rid, created, model = f"chatcmpl-{r.getrandbits(64):016x}", 1765000000 + r.randint(0, 10**6), body["model"]
    tool = _openai_tool(r, body)
    content = None if tool else _text(r)
    call_id = f"call_{r.getrandbits(48):012x}"
    usage = {"prompt_tokens": r.randint(5, 900), "completion_tokens": r.randint(1, 200)}
    usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
    finish = "tool_calls" if tool else "stop"
    if not body.get("stream"):
        message: dict[str, Any] = {"role": "assistant", "content": content, "refusal": None}
        if tool:
            fn = {"name": tool[0], "arguments": json.dumps(tool[1])}
            message["tool_calls"] = [{"id": call_id, "type": "function", "function": fn}]
        return _json(
            {
                "id": rid,
                "object": "chat.completion",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "message": message, "logprobs": None, "finish_reason": finish}],
                "usage": usage,
                "system_fingerprint": "fp_cassette",
            },
        )

    def chunk(delta: dict[str, Any], finish_reason: str | None = None) -> dict[str, Any]:
        choice = {"index": 0, "delta": delta, "logprobs": None, "finish_reason": finish_reason}
        return {"id": rid, "object": "chat.completion.chunk", "created": created, "model": model, "choices": [choice]}

    events: list[tuple[str | None, Any]] = [(None, chunk({"role": "assistant", "content": ""}))]
    if tool:
        head = {"index": 0, "id": call_id, "type": "function", "function": {"name": tool[0], "arguments": ""}}
        events.append((None, chunk({"tool_calls": [head]})))
        for piece in _pieces(r, json.dumps(tool[1])):
            events.append((None, chunk({"tool_calls": [{"index": 0, "function": {"arguments": piece}}]})))
    else:
        events += [(None, chunk({"content": piece})) for piece in _pieces(r, content or "")]
    events.append((None, chunk({}, finish)))
    if (body.get("stream_options") or {}).get("include_usage"):
        last = {"id": rid, "object": "chat.completion.chunk", "created": created, "model": model, "choices": [], "usage": usage}
        events.append((None, last))
    events.append((None, "[DONE]"))
    return _sse(events)


def anthropic(request: Any) -> Reply:
    r, body = _rng(request), json.loads(request.content)
    mid, model = f"msg_{r.getrandbits(64):016x}", body["model"]
    tools, tc = body.get("tools") or [], body.get("tool_choice") or {"type": "auto"}
    use_tool = tools and tc.get("type") != "none" and (tc.get("type") in ("any", "tool") or r.random() < 0.6)
    blocks: list[dict[str, Any]] = []
    if not use_tool or r.random() < 0.3:
        blocks.append({"type": "text", "text": _text(r)})
    if use_tool:
        t = next(x for x in tools if x["name"] == tc["name"]) if tc.get("type") == "tool" else r.choice(tools)
        tid = f"toolu_{r.getrandbits(64):016x}"
        blocks.append({"type": "tool_use", "id": tid, "name": t["name"], "input": _args(r, t.get("input_schema"))})
    stop = "tool_use" if use_tool else "end_turn"
    usage = {"input_tokens": r.randint(5, 900), "output_tokens": r.randint(1, 200)}
    if not body.get("stream"):
        message = {
            "id": mid,
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": blocks,
            "stop_reason": stop,
            "stop_sequence": None,
            "usage": usage,
        }
        return _json(message)
    start = {"id": mid, "type": "message", "role": "assistant", "model": model, "content": [],
             "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": usage["input_tokens"], "output_tokens": 1}}
    events: list[tuple[str | None, Any]] = [("message_start", {"type": "message_start", "message": start})]
    for i, b in enumerate(blocks):
        if b["type"] == "text":
            events.append(("content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}}))
            deltas = [{"type": "text_delta", "text": p} for p in _pieces(r, b["text"])]
        else:
            empty = {**b, "input": {}}
            events.append(("content_block_start", {"type": "content_block_start", "index": i, "content_block": empty}))
            deltas = [{"type": "input_json_delta", "partial_json": p} for p in _pieces(r, json.dumps(b["input"]))]
        events += [("content_block_delta", {"type": "content_block_delta", "index": i, "delta": d}) for d in deltas]
        events.append(("content_block_stop", {"type": "content_block_stop", "index": i}))
    delta = {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": usage["output_tokens"]}}
    events += [("message_delta", delta), ("message_stop", {"type": "message_stop"})]
    return _sse(events)


def respond(request: Any) -> Reply:
    """The stub response for any provider request."""
    return anthropic(request) if request.url.host.endswith("anthropic.com") else openai(request)
