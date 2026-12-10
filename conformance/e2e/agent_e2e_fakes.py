"""Fakes for agent_e2e.py: the keyword memory provider and the scripted OpenAI-shaped stub.

The TS twins are in conformance/runners/ts/agent-e2e-fakes.ts; both must behave identically, since
memories reach the system prompt and the strict cassette match compares whole request bodies.
"""

from __future__ import annotations

import abc
import json
import re
from typing import Any

from continuum.memory.base import BaseMemoryProvider
from continuum.memory.types import MemoryAddResult, MemoryEntry, MemorySearchResult

SPECIALIST_PROMPT = "You are the specialist."


def _words(text: str) -> set[str]:
    return set(re.findall(r"\w+", text.lower()))


class KeywordMemory(BaseMemoryProvider):
    """Long-term memory scored by shared words with the query (score = shared / query words)."""

    def __init__(self, user_id: str, facts: list[str]) -> None:
        self.entries = [MemoryEntry(id=f"m{i}", memory=f, user_id=user_id) for i, f in enumerate(facts)]
        self.adds: list[dict[str, Any]] = []
        self.searches: list[dict[str, Any]] = []

    async def add(self, messages: Any, *, user_id: str | None = None, agent_id: str | None = None,
                  conversation_id: str | None = None, metadata: dict[str, Any] | None = None,
                  custom_prompt: str | None = None, infer: bool = True, pre_store_filter: Any = None) -> MemoryAddResult:
        self.adds.append({"messages": messages, "user_id": user_id, "agent_id": agent_id,
                          "conversation_id": conversation_id, "infer": infer})
        return MemoryAddResult(message="ok")

    async def search(self, query: str, *, user_id: str | None = None, agent_id: str | None = None,
                     conversation_id: str | None = None, limit: int = 5,
                     filters: dict[str, Any] | None = None) -> MemorySearchResult:
        self.searches.append({"query": query, "user_id": user_id, "limit": limit})
        q = _words(query)
        hits = []
        for e in self.entries:
            shared = len(q & _words(e.memory))
            if shared and e.user_id == user_id:
                hits.append(e.model_copy(update={"score": shared / len(q)}))
        hits = sorted(hits, key=lambda e: -(e.score or 0))[:limit]
        return MemorySearchResult(results=hits, query=query, limit=limit, total_results=len(hits))

    def dump(self) -> dict[str, Any]:
        return {"adds": self.adds, "searches": self.searches}

    @property
    def provider_name(self) -> str:
        return "keyword"

    @property
    def is_initialized(self) -> bool:
        return True


def _unused(*_a: Any, **_k: Any) -> Any:
    raise NotImplementedError


for _name in list(KeywordMemory.__abstractmethods__):
    setattr(KeywordMemory, _name, _unused)
abc.update_abstractmethods(KeywordMemory)


Reply = tuple[int, dict[str, str], bytes]


def scripted_reply(request: Any, queues: dict[str, Any]) -> Reply:
    """The next scripted turn for this agent, in the shape the request asked for (stream or not)."""
    body = json.loads(request.content)
    msgs = body.get("messages") or []
    is_child = any(m.get("role") == "system" and str(m.get("content", "")).startswith(SPECIALIST_PROMPT) for m in msgs)
    queue = queues["child" if is_child else "main"]
    queues["n"] = n = queues.get("n", 0) + 1
    turn = queue.pop(0) if queue else {"text": "done"}
    model = body["model"]
    rid, created = f"chatcmpl-e2e{n:04d}", 1765000000 + n
    if "error" in turn:
        err = {"error": {"message": f"scripted failure {turn['error']}", "type": "invalid_request_error",
                         "param": None, "code": f"e{turn['error']}"}}
        return turn["error"], {"content-type": "application/json"}, json.dumps(err).encode()
    calls = [
        {"id": f"call_e2e{n:02d}{k}", "type": "function", "function": {"name": c["name"], "arguments": json.dumps(c["args"])}}
        for k, c in enumerate(turn.get("tool_calls") or [])
    ]
    text = turn.get("text")
    finish = "tool_calls" if calls else "stop"
    usage = {"prompt_tokens": 10 + n, "completion_tokens": 5, "total_tokens": 15 + n}
    if not body.get("stream"):
        message: dict[str, Any] = {"role": "assistant", "content": text, "refusal": None}
        if calls:
            message["tool_calls"] = calls
        out = {"id": rid, "object": "chat.completion", "created": created, "model": model,
               "choices": [{"index": 0, "message": message, "logprobs": None, "finish_reason": finish}], "usage": usage}
        return 200, {"content-type": "application/json"}, json.dumps(out).encode()

    def chunk(delta: dict[str, Any], fin: str | None = None) -> str:
        c = {"index": 0, "delta": delta, "logprobs": None, "finish_reason": fin}
        return json.dumps({"id": rid, "object": "chat.completion.chunk", "created": created, "model": model, "choices": [c]})

    events = [chunk({"role": "assistant", "content": ""})]
    for k, c in enumerate(calls):
        events.append(chunk({"tool_calls": [{"index": k, **c}]}))
    if text:
        # split the text into a few deltas so CONTENT_DELTA ordering is exercised
        cuts = [0, *sorted({max(1, len(text) * j // 3) for j in (1, 2)}), len(text)]
        events += [chunk({"content": text[a:b]}) for a, b in zip(cuts, cuts[1:]) if b > a]
    events.append(chunk({}, finish))
    sse = "\n\n".join(f"data: {e}" for e in [*events, "[DONE]"]) + "\n\n"
    return 200, {"content-type": "text/event-stream"}, sse.encode()
