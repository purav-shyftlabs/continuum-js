"""Record the provider cassettes (``conformance/cassettes/providers/*.json``) with the REAL Python providers.

Each cassette holds one generated scenario per provider (messages, config, tools, tool_choice,
complete or stream) in ``call``, the Python result in ``call.expected``, and the HTTP exchange.
The TS suite (tests/cross/cassettes/providers.test.ts) replays it through the TS provider and
needs the same request body and the same parsed result.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
      .cache/py/bin/python conformance/cassettes/python/record_providers.py [--verify]

A provider whose API key is set (``OPENAI_API_KEY``, ``ANTHROPIC_API_KEY``, ``GEMINI_API_KEY``,
``SMART_GATEWAY_URL`` + ``SMART_GATEWAY_API_KEY``) is recorded live. Otherwise the local stub
(stub.py) answers, and the cassette is marked ``synthetic`` (re-record in the nightly job).
``--verify`` replays every cassette through the Python providers offline and checks the result.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import random
import sys
from pathlib import Path
from collections.abc import Iterator
from typing import Any
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
from _cassettes import Cassette, _http_modules, use_cassette  # noqa: E402
import stub  # noqa: E402

DIR = Path(__file__).resolve().parents[1]
SEED = 20261210
PER_PROVIDER = 6
GATEWAY_URL = "https://gateway.example.com/v1"
FAKE_KEY = "cassette-placeholder-key"
SYNTHETIC = {"synthetic": True, "note": "synthetic, re-record in nightly"}

MODELS = {
    "openai": ["gpt-4o-mini", "gpt-4.1", "gpt-5-mini", "openai/gpt-4o"],
    "anthropic": ["claude-sonnet-4-5", "anthropic/claude-haiku-4-5", "claude-opus-4-1"],
    "gemini": ["gemini-2.5-flash", "gemini/gemini-2.5-pro", "google/gemini-2.5-flash-lite"],
    "gateway": ["openai/gpt-4o", "auto/cheap", "anthropic/claude-sonnet-4-5", "gpt-4o-mini"],
}
LIVE_KEYS = {
    "openai": ["OPENAI_API_KEY"],
    "anthropic": ["ANTHROPIC_API_KEY"],
    "gemini": ["GEMINI_API_KEY"],
    "gateway": ["SMART_GATEWAY_URL", "SMART_GATEWAY_API_KEY"],
}
TEXT = ["Reply with one word", "What is 2+2?", "café ☕ naïve", "日本語で", 'quote "x" \\ back', "line\nbreak", "🙂"]


def _live(provider: str) -> bool:
    return all(os.getenv(k) for k in LIVE_KEYS[provider])


def make_provider(name: str, options: dict[str, Any]):
    from continuum.llm.providers.anthropic_provider import AnthropicProvider
    from continuum.llm.providers.gateway_provider import GatewayProvider
    from continuum.llm.providers.gemini_provider import GeminiProvider
    from continuum.llm.providers.openai_provider import OpenAIProvider

    live = _live(name)
    key = os.getenv(LIVE_KEYS[name][-1]) if live else FAKE_KEY
    if name == "openai":
        return OpenAIProvider(api_key=key, max_retries=0)
    if name == "anthropic":
        return AnthropicProvider(api_key=key, max_retries=0)
    if name == "gemini":
        return GeminiProvider(api_key=key, max_retries=0)
    url = os.getenv("SMART_GATEWAY_URL") if live else options["gateway_url"]
    return GatewayProvider(gateway_url=url, api_key=key, router_mode=options["router_mode"], max_retries=0)


def scenario(provider: str, i: int) -> dict[str, Any]:
    r = random.Random(f"{SEED}:cassettes:{provider}:{i}")
    messages: list[dict[str, Any]] = []
    if r.random() < 0.6:
        messages.append({"role": "system", "content": r.choice(TEXT)})
    for turn in range(r.choice([1, 1, 3])):
        messages.append({"role": "user" if turn % 2 == 0 else "assistant", "content": r.choice(TEXT)})
    tools = [
        {
            "type": "function",
            "function": {
                "name": f"tool_{r.choice(['lookup', 'add', 'search'])}_{k}",
                "description": r.choice(TEXT),
                "parameters": {
                    "type": "object",
                    "properties": {f"p{j}": {"type": r.choice(["string", "integer", "number", "boolean"])} for j in range(r.randint(0, 3))},
                },
            },
        }
        for k in range(r.choice([0, 0, 1, 2]))
    ]
    tool_choice = None
    if tools:
        tool_choice = r.choice([None, "auto", "required", {"type": "function", "function": {"name": tools[0]["function"]["name"]}}])
    config = {
        "model": r.choice(MODELS[provider]),
        "temperature": r.choice([None, 0.0, 0.7, 1.0]),
        "max_tokens": r.choice([None, 64, 256]),
    }
    if r.random() < 0.3:
        config["top_p"] = r.choice([0.5, 0.9])
    if provider == "anthropic":
        # shortcut: anthropic>=2 (the .cache/py venv) dropped temperature/top_p from
        # messages.create, which v2.1.0 still passes; re-add once the recorder pins anthropic<2.
        config["temperature"] = None
        config.pop("top_p", None)
    if r.random() < 0.3:
        config["stop"] = r.choice(["END", ["END", "STOP"]])
    options = {"gateway_url": GATEWAY_URL, "router_mode": r.choice([None, "modest", "quality"])} if provider == "gateway" else {}
    return {
        "provider": provider,
        "provider_options": options,
        "kind": r.choice(["acomplete", "astream"]),
        "messages": messages,
        "config": config,
        "tools": tools or None,
        "tool_choice": tool_choice,
    }


async def run(call: dict[str, Any]) -> Any:
    from continuum.llm.config import LLMConfig

    provider = make_provider(call["provider"], call["provider_options"])
    args = (call["messages"], LLMConfig(**call["config"]), call["tools"], call["tool_choice"])
    if call["kind"] == "acomplete":
        return (await provider.acomplete(*args)).model_dump(mode="json", exclude={"raw_response"})
    return [c.model_dump(mode="json") async for c in provider.astream(*args)]


def _stub_patches(mod: Any) -> list[Any]:
    def reply(request: Any) -> Any:
        status, headers, content = stub.respond(request)
        return mod.Response(status, headers=headers, content=content, request=request)

    async def handle_async(_transport: Any, request: Any) -> Any:
        await request.aread()
        return reply(request)

    def handle_sync(_transport: Any, request: Any) -> Any:
        request.read()
        return reply(request)

    return [
        mock.patch.object(mod.AsyncHTTPTransport, "handle_async_request", handle_async),
        mock.patch.object(mod.HTTPTransport, "handle_request", handle_sync),
    ]


async def record(name: str, call: dict[str, Any]) -> None:
    live = _live(call["provider"])
    meta = {"version": "2.1.0", **({} if live else SYNTHETIC)}
    with contextlib_stub(not live), use_cassette(name, mode="record", directory=DIR, recorded_with=meta) as cas:
        expected = await run(call)
    assert isinstance(cas, Cassette)
    for it in cas.data["interactions"]:
        it["match"] = {"on": ["method", "url", "body"]}  # strict: the whole canonical body must match
    cas.data["call"] = {**call, "expected": expected}
    cas.save()


@contextlib.contextmanager
def contextlib_stub(enabled: bool) -> Iterator[None]:
    """Route the 'real' transports to the stub (the record wrapper sits on top): no network."""
    with contextlib.ExitStack() as stack:
        for mod in _http_modules() if enabled else []:
            for p in _stub_patches(mod):
                stack.enter_context(p)
        yield


async def verify(name: str) -> None:
    data = Cassette(DIR / f"{name}.json", "replay").data
    call = data["call"]
    with use_cassette(name, mode="replay", directory=DIR) as cas:
        got = await run(call)
    assert got == call["expected"], f"{name}: replay result differs"
    assert cas is not None and cas.unused() == 0, f"{name}: {cas.unused()} interaction(s) not used"


async def main() -> None:
    names = [(f"providers/{p}-scenario-{i:02d}", p, i) for p in MODELS for i in range(PER_PROVIDER)]
    for name, p, i in names:
        if "--verify" in sys.argv:
            await verify(name)
        else:
            await record(name, scenario(p, i))
    mode = "verified (replay)" if "--verify" in sys.argv else "recorded"
    live = [p for p in MODELS if _live(p)]
    print(f"{len(names)} provider cassettes {mode}; live: {live or 'none'} (others synthetic)")


if __name__ == "__main__":
    asyncio.run(main())
