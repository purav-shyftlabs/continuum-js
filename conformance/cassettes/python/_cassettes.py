"""Shared LLM cassettes for the test suite (``continuum-cassette/1``).

Proposed upstream as ``tests/_cassettes.py`` (``tests-_cassettes.patch`` next to this file adds it).
The TypeScript port's ``@shyftlabs/continuum-test-utils`` ``cassette()`` reads and writes the same files.

Modes come from ``CONTINUUM_CASSETTES=replay|record|off`` (default ``off``: live, nothing saved):

- ``replay``: the recorded responses are served; no network. A request that matches no unused
  interaction fails with a body diff against the nearest recorded request.
- ``record``: the real transport is wrapped; every exchange is captured and written on exit,
  scrubbed (auth headers dropped, API keys and bearer tokens redacted).

Every OpenAI-compatible provider (OpenAI, Azure, Gemini's OpenAI endpoint, the gateway) and
Anthropic go through httpx's transport classes, so one mechanism covers them all. respx is not
used: it patches only ``httpx``, while openai>=3 and anthropic>=2 ship on the ``httpx2`` fork, so
``HTTPTransport``/``AsyncHTTPTransport`` are patched directly in whichever of the two is installed::

    from tests._cassettes import use_cassette

    async def test_chat(real_llm_client, request):
        with use_cassette(f"integration/{cassette_slug(request.node.nodeid)}"):
            await real_llm_client.chat(...)
"""

from __future__ import annotations

import contextlib
import copy
import datetime
import json
import os
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from unittest import mock

from urllib.parse import urlsplit

SCHEMA = "continuum-cassette/1"
DEFAULT_MATCH_ON = ["method", "url", "body.model", "body.messages", "body.tools"]
CASSETTE_DIR = Path(os.getenv("CONTINUUM_CASSETTE_DIR") or Path(__file__).parent / "cassettes")
REDACTED = "<redacted>"

# Same rules as the TS scrubber and scripts/conformance/scan-cassettes.ts.
_SECRETS = [
    re.compile(r"(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{8,}"),
    re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE),
]
_KEPT_HEADERS = {"content-type"}


def cassette_mode() -> str:
    """The mode from ``CONTINUUM_CASSETTES`` (unset: off)."""
    v = (os.getenv("CONTINUUM_CASSETTES") or "").strip().lower() or "off"
    if v not in ("replay", "record", "off"):
        raise ValueError(f"CONTINUUM_CASSETTES must be replay, record or off, got {v!r}")
    return v


def cassette_slug(node_id: str) -> str:
    """The file slug of a pytest node id (ASCII only, identical to the TS ``cassetteSlug``)."""
    return re.sub(r"[^A-Za-z0-9]+", "-", node_id).strip("-").lower()


def scrub_value(value: Any) -> Any:
    """A deep copy with every string (and dict key) that looks like a secret redacted."""
    if isinstance(value, str):
        for rx in _SECRETS:
            value = rx.sub(REDACTED, value)
        return value
    if isinstance(value, list):
        return [scrub_value(v) for v in value]
    if isinstance(value, dict):
        return {scrub_value(k): scrub_value(v) for k, v in value.items()}
    return value


def scrub_headers(headers: Any) -> dict[str, str]:
    """Only the allow-listed headers, names lower-cased."""
    return {k.lower(): scrub_value(v) for k, v in dict(headers).items() if k.lower() in _KEPT_HEADERS}


def canonical_body(body: Any) -> Any:
    """Body with the volatile fields removed (and secrets scrubbed, as at record time)."""
    out = scrub_value(copy.deepcopy(body))
    if isinstance(out, dict):
        out.pop("user", None)
        out.pop("stream_options", None)
        if isinstance(out.get("metadata"), dict):
            out["metadata"].pop("session_id", None)
            out["metadata"].pop("run_id", None)
    return out


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _value_at(req: dict[str, Any], path: str) -> Any:
    head, *rest = path.split(".")
    v = canonical_body(req["body"]) if head == "body" else req[head]
    for key in rest:
        v = v.get(key) if isinstance(v, dict) else None
    return v


def _parse(content: bytes) -> Any:
    if not content:
        return None
    text = content.decode("utf-8")
    try:
        return json.loads(text)
    except ValueError:
        return text


def _request_dict(request: Any) -> dict[str, Any]:
    return {
        "method": request.method.upper(),
        "url": str(request.url),
        "headers": dict(request.headers),
        "body": _parse(request.content),
    }


def _provider_for(url: str) -> str:
    host = urlsplit(url).hostname or ""
    for suffix, name in (
        ("openai.com", "openai"),
        ("openai.azure.com", "openai"),
        ("anthropic.com", "anthropic"),
        ("googleapis.com", "gemini"),
        ("openrouter.ai", "openrouter"),
    ):
        if host.endswith(suffix):
            return name
    return "gateway"


def json_diff(expected: Any, actual: Any, path: str = "$") -> list[str]:
    """Paths where two JSON values differ (for the mismatch report)."""
    if isinstance(expected, dict) and isinstance(actual, dict):
        keys = list(dict.fromkeys([*expected, *actual]))
        return [d for k in keys for d in json_diff(expected.get(k), actual.get(k), f"{path}.{k}")]
    if isinstance(expected, list) and isinstance(actual, list) and len(expected) == len(actual):
        return [d for i, (e, a) in enumerate(zip(expected, actual)) for d in json_diff(e, a, f"{path}.{i}")]
    if canonical_json(expected) == canonical_json(actual):
        return []
    return [f"{path}: expected {canonical_json(expected)}, got {canonical_json(actual)}"]


class Cassette:
    """One cassette file and its replay/record state."""

    def __init__(self, path: Path, mode: str, recorded_with: dict[str, Any] | None = None):
        self.path = path
        self.mode = mode
        self._used: set[int] = set()
        if mode == "replay":
            if not path.exists():
                raise FileNotFoundError(f"cassette not found: {path} (record it first)")
            self.data = json.loads(path.read_text("utf-8"))
            if self.data.get("schema") != SCHEMA:
                raise ValueError(f"{path}: not a {SCHEMA} cassette")
        else:
            from continuum import __version__

            at = datetime.datetime.now(datetime.timezone.utc).isoformat()
            meta = {"sdk": "python", "version": __version__, "at": at, **(recorded_with or {})}
            self.data = {"schema": SCHEMA, "recorded_with": meta, "interactions": []}

    def unused(self) -> int:
        return len(self.data["interactions"]) - len(self._used)

    def replay(self, request: Any) -> tuple[int, dict[str, str], bytes]:
        seen = _request_dict(request)
        for i, it in enumerate(self.data["interactions"]):
            on = (it.get("match") or {}).get("on") or DEFAULT_MATCH_ON
            if i not in self._used and all(
                canonical_json(_value_at(it["request"], p)) == canonical_json(_value_at(seen, p)) for p in on
            ):
                self._used.add(i)
                return self._response(it["response"])
        raise AssertionError(self._mismatch(seen))

    @staticmethod
    def _response(r: dict[str, Any]) -> tuple[int, dict[str, str], bytes]:
        headers = dict(r.get("headers") or {})
        if r.get("sse") is not None:
            headers.setdefault("content-type", "text/event-stream")
            return r["status"], headers, ("\n\n".join(r["sse"]) + "\n\n").encode()
        if r.get("body") is None:
            return r["status"], headers, b""
        headers.setdefault("content-type", "application/json")
        body = r["body"]
        # A JSON response's body is parsed JSON (even a bare string); anything else is kept as text.
        is_json = "json" in headers["content-type"].lower()
        text = body if isinstance(body, str) and not is_json else json.dumps(body, ensure_ascii=False)
        return r["status"], headers, text.encode()

    def capture(self, request: Any, status: int, headers: Any, content: bytes) -> None:
        sse = "text/event-stream" in headers.get("content-type", "")
        text = content.decode("utf-8")
        self.data["interactions"].append(
            {
                "provider": _provider_for(str(request.url)),
                "request": _request_dict(request),
                "match": {"on": list(DEFAULT_MATCH_ON)},
                "response": {
                    "status": status,
                    "headers": dict(headers),
                    "body": None if sse else _parse(content),
                    "sse": [e for e in re.split(r"\r?\n\r?\n", text) if e.strip()] if sse else None,
                },
            }
        )

    def save(self) -> None:
        data = copy.deepcopy(self.data)
        for it in data["interactions"]:
            it["request"]["headers"] = scrub_headers(it["request"]["headers"])
            it["response"]["headers"] = scrub_headers(it["response"]["headers"])
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(scrub_value(data), indent=2, ensure_ascii=False) + "\n", "utf-8")

    def _mismatch(self, seen: dict[str, Any]) -> str:
        free = [it for i, it in enumerate(self.data["interactions"]) if i not in self._used]
        head = f"no unused interaction in {self.path} matches {seen['method']} {seen['url']}"
        if not free:
            return f"{head} (all {len(self.data['interactions'])} used)"
        near = next(
            (it for it in free if it["request"]["method"] == seen["method"] and it["request"]["url"] == seen["url"]),
            free[0],
        )
        r = near["request"]
        diff = json_diff(
            {"method": r["method"], "url": r["url"], "body": canonical_body(r["body"])},
            {"method": seen["method"], "url": seen["url"], "body": canonical_body(seen["body"])},
        )
        return head + "; diff against the nearest recorded request:\n  " + "\n  ".join(diff)


def _http_modules() -> list[Any]:
    mods = []
    for name in ("httpx", "httpx2"):
        with contextlib.suppress(ImportError):
            mods.append(__import__(name))
    return mods


def _patches(mod: Any, cas: Cassette) -> list[Any]:
    """Replace (replay) or wrap (record) the module's sync and async transports."""
    orig_async = mod.AsyncHTTPTransport.handle_async_request
    orig_sync = mod.HTTPTransport.handle_request

    def respond(request: Any, status: int, headers: Any, content: bytes) -> Any:
        # content is complete and decoded, so the length/encoding headers no longer apply
        h = mod.Headers(headers)
        for k in ("content-encoding", "content-length", "transfer-encoding"):
            h.pop(k, None)
        return mod.Response(status, headers=h, content=content, request=request)

    async def handle_async(transport: Any, request: Any) -> Any:
        await request.aread()
        if cas.mode == "replay":
            return respond(request, *cas.replay(request))
        res = await orig_async(transport, request)
        content = await res.aread()
        cas.capture(request, res.status_code, res.headers, content)
        return respond(request, res.status_code, res.headers, content)

    def handle_sync(transport: Any, request: Any) -> Any:
        request.read()
        if cas.mode == "replay":
            return respond(request, *cas.replay(request))
        res = orig_sync(transport, request)
        content = res.read()
        cas.capture(request, res.status_code, res.headers, content)
        return respond(request, res.status_code, res.headers, content)

    return [
        mock.patch.object(mod.AsyncHTTPTransport, "handle_async_request", handle_async),
        mock.patch.object(mod.HTTPTransport, "handle_request", handle_sync),
    ]


@contextlib.contextmanager
def use_cassette(
    name: str,
    *,
    mode: str | None = None,
    directory: Path | None = None,
    recorded_with: dict[str, Any] | None = None,
) -> Iterator[Cassette | None]:
    """Replay or record ``<directory>/<name>.json`` (``name`` is ``<suite>/<test-node-slug>``)."""
    mode = mode or cassette_mode()
    if mode == "off":
        yield None
        return
    cas = Cassette((directory or CASSETTE_DIR) / f"{name}.json", mode, recorded_with)
    with contextlib.ExitStack() as stack:
        for mod in _http_modules():
            for p in _patches(mod, cas):
                stack.enter_context(p)
        yield cas
    if mode == "record":
        cas.save()
