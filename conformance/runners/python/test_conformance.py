"""Static conformance runner for the Python SDK (spec 08 section 4.4).

Runs every case in conformance/fixtures against the Python SDK with Python adapters, comparing by
the case's mode. Mirrored into the Python repo as tests/conformance/test_conformance.py.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        .cache/py/bin/python -m pytest -p no:cacheprovider -q conformance/runners/python

CONFORMANCE_FIXTURES overrides the fixtures directory (the Python repo points it at its checkout).
"""

from __future__ import annotations

import datetime as dt
import fnmatch
import json
import os
import re
import tempfile
from pathlib import Path
from unittest import mock

import pytest

FIXTURES = Path(os.environ.get("CONFORMANCE_FIXTURES", Path(__file__).resolve().parents[2] / "fixtures"))
EPOCH = dt.datetime(1970, 1, 1, tzinfo=dt.UTC)


# --- pycompat -------------------------------------------------------------------------------------


def _float(v):
    return float(v) if isinstance(v, str) else v


def _datetimes(v):
    if isinstance(v, list):
        return [_datetimes(x) for x in v]
    if isinstance(v, dict):
        if set(v) == {"$datetime_ms"}:
            return EPOCH + dt.timedelta(milliseconds=v["$datetime_ms"])
        return {k: _datetimes(x) for k, x in v.items()}
    return v


def _json_default(i):
    s = json.dumps(_datetimes(i["value"]), default=str)
    return {"json": s, "len": len(s)}


def _printf(i):
    return i["format"] % tuple(i["args"]) if i["args"] else i["format"]


PYCOMPAT = {
    "repr": lambda i: repr(i["value"]),
    "json-dumps": lambda i: json.dumps(i["value"], sort_keys=i["sort_keys"], ensure_ascii=i["ensure_ascii"]),
    "json-dumps-default": _json_default,
    "isoformat": lambda i: (EPOCH + dt.timedelta(microseconds=i["epoch_us"])).isoformat(),
    "float-str": lambda i: str(_float(i["value"])),
    "fnmatch": lambda i: {"match": fnmatch.fnmatchcase(i["name"], i["pattern"]),
                          "translate": fnmatch.translate(i["pattern"])},
    "casefold": lambda i: i["value"].casefold(),
    "strip": lambda i: i["value"].strip(),
    "len": lambda i: {"len": len(i["value"]), "slice": i["value"][i["start"]:i["stop"]]},
    "printf": _printf,
    "round": lambda i: round(i["value"], i["ndigits"]),
    "repr-codepoints": lambda i: repr(i["value"]),
    "fromisoformat": lambda i: dt.datetime.fromisoformat(i["value"]).isoformat(),
    "json-loads": lambda i: json.dumps(json.loads(i["text"])),
}


# --- session --------------------------------------------------------------------------------------


def _session():
    from continuum.session.config import SessionConfig
    from continuum.session.identity import compute_session_id, hash_key, legacy_session_id
    from continuum.session.providers.redis import RedisSessionProvider
    from continuum.session.types import SessionMessage, SessionMetadata

    def ids(i):
        args = (i["session_id"], i["user_id"], i["conversation_id"])
        return {"session_id": compute_session_id(*args, secret=i["secret"]), "legacy": legacy_session_id(*args)}

    def keys(i):
        kw = {} if i.get("ttl_seconds") is None else {"ttl_seconds": i["ttl_seconds"]}
        config = SessionConfig(key_prefix=i["key_prefix"], **kw)
        p = RedisSessionProvider(config, auto_initialize=False)
        sid = i["session_id"]
        return {"metadata": p._get_metadata_key(sid), "messages": p._get_session_key(sid),
                "ttl_seconds": config.ttl_seconds}

    return {
        "identity-vectors": ids,
        "identity-anonymous": lambda i: compute_session_id(None, i["user_id"], i["conversation_id"],
                                                           secret=i["secret"]),
        "hash-key": lambda i: hash_key(i["plaintext_key"], i["secret"]),
        "metadata": lambda i: json.dumps(SessionMetadata.from_dict(i).to_dict()),
        "messages": lambda i: json.dumps(SessionMessage.from_dict(i).to_dict()),
        "keys": keys,
        **_session_providers(SessionConfig, RedisSessionProvider),
    }


def _session_providers(SessionConfig, RedisSessionProvider):
    """Provider cases (05-WP6): "redis" over one shared fakeredis store, "memory" over one dict."""
    import asyncio

    import fakeredis.aioredis

    from continuum.llm.types import ChatMessage
    from continuum.session.providers.memory import MemorySessionProvider

    def store(kind):
        return {} if kind == "memory" else fakeredis.aioredis.FakeRedis(decode_responses=True)

    def provider(kind, shared, **cfg):
        config = SessionConfig(enabled=True, redis_host="localhost", **cfg)
        if kind == "memory":
            p = MemorySessionProvider(config)
            p._store = shared
        else:
            p = RedisSessionProvider(config, auto_initialize=False)
            p._redis, p._initialized = shared, True
        return p

    async def migration(i):
        shared = store(i["provider"])
        hashed = provider(i["provider"], shared, hash_session_ids=i["secret"] is not None,
                          session_id_secret=i["secret"])
        legacy = provider(i["provider"], shared)
        args = {"user_id": i["user_id"], "conversation_id": i["conversation_id"]}
        if i["existing"] is not None:
            sid = await hashed.get_or_create_session(**args)
            for m in i["existing"]:
                await hashed.add_message(sid, ChatMessage(**m))
        old = await legacy.get_or_create_session(**args)
        for m in i["legacy"]:
            await legacy.add_message(old, ChatMessage(**m))
        sid = await hashed.get_or_create_session(**args)
        meta = await hashed.get_session_metadata(sid)
        return {"session_id": sid, "messages": [m.to_dict() for m in await hashed.get_messages(sid)],
                "metadata": {"session_id": meta.session_id, "user_id": meta.user_id,
                             "conversation_id": meta.conversation_id, "message_count": meta.message_count},
                "legacy_id": old,
                "legacy_remains": old != sid and await legacy.get_session_metadata(old) is not None}

    async def malformed(i):
        shared = store("redis")
        p = provider("redis", shared)
        sid = await p.get_or_create_session(session_id="malformed")
        for entry in i["entries"]:
            await shared.rpush(p._get_session_key(sid), entry)
        return {"messages": [m.to_dict() for m in await p.get_messages(sid, i["limit"])],
                "llen": (await p.get_session_metadata(sid)).message_count}

    async def window(i):
        p = provider(i["provider"], store(i["provider"]), max_messages=i["max_messages"],
                     sliding_window_trim_count=i["trim_count"], message_limit_strategy=i["strategy"])
        sid = await p.get_or_create_session(session_id="window")
        raised = None
        for n in range(i["n"]):
            try:
                await p.add_message(sid, ChatMessage(role=i["roles"][n % len(i["roles"])], content=f"m{n}"))
            except Exception as e:
                raised = {"at": n, "error": type(e).__name__, "message": str(e)}
                break
        return {"contents": [m.content for m in await p.get_messages(sid, i["limit"])],
                "message_count": (await p.get_session_metadata(sid)).message_count, "raised": raised}

    return {name: (lambda f: lambda i: asyncio.run(f(i)))(f)
            for name, f in {"provider-migration": migration, "provider-malformed": malformed,
                            "provider-window": window}.items()}


# --- trace ----------------------------------------------------------------------------------------


def _trace():
    from continuum.agent.trace.diff import diff_traces
    from continuum.agent.trace.fork import apply_override
    from continuum.agent.trace.store import RedisTraceStore
    from continuum.agent.trace.types import DecisionTrace

    def keys(i):
        kw = {} if i["prefix"] is None else {"prefix": i["prefix"]}
        store = RedisTraceStore(client=object(), **kw)
        return {"key": store._key(i["run_id"]), "ttl_seconds": store._ttl}

    return {
        "decision-trace-v2": lambda i: json.dumps(DecisionTrace.from_dict(i).to_dict()),
        "redacted": lambda i: json.dumps(DecisionTrace.from_dict(i["trace"]).redacted_copy(i["policy_name"]).to_dict()),
        "override": lambda i: apply_override(i["messages"], i["override"]),
        "diff": lambda i: diff_traces(DecisionTrace.from_dict(i["a"]), DecisionTrace.from_dict(i["b"])),
        "keys": keys,
        "isoformat": lambda i: dt.datetime.fromisoformat(i["value"]).isoformat(),
        "from-dict-errors": lambda i: json.dumps(DecisionTrace.from_dict(i).to_dict()),
        "recorder": _trace_recorder,
    }


def _trace_recorder(i):
    from continuum.agent.trace.recorder import TraceRecorder
    from continuum.agent.trace.types import StepKind

    def call(rec, op):
        args = [StepKind(op["args"][0]), *op["args"][1:]] if op["op"] == "record" else op["args"]
        return getattr(rec, op["op"])(*args, **op["kwargs"])

    rec = TraceRecorder(i["run_id"], i["root_agent"], i["user_query"], checkpoint=i["checkpoint"])
    ids = []
    for op in i["ops"]:
        if op["op"] == "absorb":
            branch = TraceRecorder(i["run_id"] + ":b", i["root_agent"], checkpoint=i["checkpoint"])
            for b in op["branch"]:
                call(branch, b)
            rec.absorb(branch.trace.steps, **op["kwargs"])
        else:
            ids.append(call(rec, op))
    d = rec.build_trace(**i["build"]).to_dict()
    d["created_at"] = None
    for s in d["steps"]:
        s["started_at"] = None
    return {"ids": ids, "last_step_id": rec.last_step_id(), "trace": d}


# --- cli ------------------------------------------------------------------------------------------


def _with_env(text, fn):
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / ".env"
        if text is not None:
            path.write_text(text)
        result = fn(path)
        return result, path.read_text() if path.exists() else None


def _cli():
    from continuum import cli

    def managed_env(i):
        warnings, text = _with_env(i["env"], lambda p: cli.apply_managed_env(p, i["profile"]))
        return {"env": text, "warnings": warnings}

    def compose_argv(i):
        with mock.patch.object(cli, "compose_file_path", lambda: Path(i["compose_file"])):
            env_file = Path(i["env_file"]) if i["env_file"] else None
            return cli.build_compose_command(i["action"], i["profile"], env_file=env_file,
                                             extra_args=i["extra_args"])

    def minio_secret(i):
        env = {k: v for k, v in os.environ.items() if k != "MINIO_ROOT_PASSWORD"}
        if i["shell"] is not None:
            env["MINIO_ROOT_PASSWORD"] = i["shell"]
        with mock.patch.dict(os.environ, env, clear=True):
            messages, text = _with_env(i["env"], cli.ensure_minio_secret)
        return "\n".join(messages) + "\n---\n" + (text if text is not None else "<absent>")

    return {
        "managed-block": lambda i: cli.render_managed_block(i["profile"]),
        "managed-env": managed_env,
        "compose-argv": compose_argv,
        "minio-secret": minio_secret,
        **_generator_adapters("generate_cli"),  # 08-WP9: json-spec, exit-code, docker-missing
    }


def _generator_module(module: str):
    """A generator module (the generators dir joins sys.path)."""
    import importlib
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    return importlib.import_module(module)


def _generator_adapters(module: str) -> dict:
    """The ADAPTERS a generator module exports."""
    return _generator_module(module).ADAPTERS


ADAPTERS = {"pycompat": lambda: PYCOMPAT, "session": _session, "trace": _trace, "cli": _cli}
ADAPTERS["scripts"] = lambda: _generator_adapters("generate_scripts")  # 08-WP9


# --- memory (05-WP2) ------------------------------------------------------------------------------


def _memory():
    from continuum.memory.scopes import (
        MemoryScope,
        get_scope_definition,
        is_scope_registered,
        list_scopes,
        register_scope,
    )

    builtin = ("user_id", "agent_id", "conversation_id")

    def setup(i):
        for d in i["register"]:
            register_scope(**d)
        return ["shared", "user", "agent", "conversation"] + [d["name"] for d in i["register"]] + ["galaxy"]

    def capture(fn):
        try:
            return fn()
        except ValueError as e:
            return {"error": type(e).__name__, "message": str(e)}

    def build(i):
        ids = {k: i[k] for k in builtin}
        if i["via"] == "init":
            return MemoryScope(**ids, custom_identifiers=i["custom"])
        if i["via"] == "from_identifiers":
            return MemoryScope.from_identifiers(**ids, **i["custom"])
        if i["via"] == "from_isolation_mode":
            return MemoryScope.from_isolation_mode(i["mode"], **ids, **i["custom"])
        if i["via"] == "shared":
            return MemoryScope.shared()
        return getattr(MemoryScope, i["via"])(i[f"{i['via']}_id"])

    def scope_build(i):
        modes = setup(i)
        s = build(i)
        return {
            "dict": s.to_dict(), "identifiers": s.to_identifiers(), "metadata": s.to_metadata(),
            "repr": repr(s), "str": str(s), "is_empty": s.is_empty(),
            "primary": {m: capture(lambda m=m: s.get_primary_identifier(m)) for m in modes},
            "validate": {m: list(s.validate_for_mode(m)) for m in modes},
        }

    def registry(i):
        setup(i)
        return {"registered": is_scope_registered(i["name"]),
                "definition": capture(lambda: get_scope_definition(i["name"]).__dict__), "scopes": list_scopes()}

    def to_mem0_config(i):  # 05-WP3: under the case's env (None = unset) and gateway settings
        from continuum.config import settings
        from continuum.memory.config import MemoryConfig

        saved = {k: getattr(settings, k) for k in i["settings"]}
        try:
            with mock.patch.dict(os.environ, {k: v for k, v in i["env"].items() if v is not None}):
                for k, v in i["env"].items():
                    if v is None:
                        os.environ.pop(k, None)
                for k, v in i["settings"].items():
                    setattr(settings, k, v)
                return MemoryConfig(**i["config"]).to_mem0_config()
        finally:
            for k, v in saved.items():
                setattr(settings, k, v)

    return {"scopes/build": scope_build, "scopes/registry": registry, "config/to-mem0-config": to_mem0_config,
            **_generator_adapters("generate_memory")}  # provider/init-credentials


ADAPTERS["memory"] = _memory


def _memory_intelligence():  # 05-WP5, as generate_memory_intelligence.py records it
    import asyncio
    from types import SimpleNamespace

    from continuum.memory.client import MemoryClient
    from continuum.memory.intelligence import IntelligenceConfig, IntelligentMemoryClient

    class FakeLLM:
        def __init__(self, reply):
            self.reply, self.prompts = reply, []

        async def chat(self, messages, **_kw):
            self.prompts.append(messages[0]["content"])
            return SimpleNamespace(content=self.reply)

    def client():
        c = object.__new__(IntelligentMemoryClient)
        c._intel = IntelligenceConfig()
        return c

    def make_filter(spec):
        if spec != "raise":
            return None if spec is None else (lambda facts: [f for f in facts if spec not in f])

        def broken(_facts):
            raise RuntimeError("filter down")
        return broken

    def writes(call):
        out, raised = [], None

        async def fake_add(self, messages, **kw):
            meta = {k: v for k, v in (kw.get("metadata") or {}).items() if k != "stored_at"}
            out.append({"messages": messages, "user_id": kw.get("user_id"), "metadata": meta,
                        "infer": kw.get("infer", True), "filtered": kw.get("pre_store_filter") is not None})

        with mock.patch.object(MemoryClient, "add", fake_add), mock.patch("asyncio.sleep", mock.AsyncMock()):
            try:
                asyncio.run(call())
            except Exception as e:  # noqa: BLE001 - the escaping error is part of the expected value
                raised = {"error": type(e).__name__, "message": str(e)}
        return {"writes": out, "raised": raised}

    def prompt(i):
        c, llm = client(), FakeLLM("")
        if i["kind"] == "importance":
            asyncio.run(c._score_importance(i["text"], llm))
        elif i["kind"] == "entities":
            writes(lambda: c._extract_and_store_entities(i["text"], "u1", llm))
        else:
            c.get_user_profile = mock.AsyncMock(return_value=i["existing"])
            writes(lambda: c._update_user_profile("u1", i["text"], llm))
        return llm.prompts[0]

    def profile(i):
        c = client()
        c.get_user_profile = mock.AsyncMock(return_value=i["existing"])
        return writes(lambda: c._update_user_profile("u1", "text", FakeLLM(i["reply"]), make_filter(i["filter"])))

    return {
        "intelligence/extract-json": lambda i: IntelligentMemoryClient._extract_json(i["content"]),
        "intelligence/prompts": prompt,
        "intelligence/importance": lambda i: asyncio.run(client()._score_importance("text", FakeLLM(i["reply"]))),
        "intelligence/entities": lambda i: writes(lambda: client()._extract_and_store_entities(
            "text", "u1", FakeLLM(i["reply"]), make_filter(i["filter"]))),
        "intelligence/profile": profile,
    }


_memory_base = ADAPTERS["memory"]
ADAPTERS["memory"] = lambda: {**_memory_base(), **_memory_intelligence()}


# --- security (03-WP3) ----------------------------------------------------------------------------


def _security():
    from continuum.exceptions import InsecureConfigurationError
    from continuum.security import secrets_guard
    from continuum.security.policy import AccessPolicy, PolicyStore

    def policy_check(i):
        policies = [AccessPolicy(**p) for p in i["policies"]]
        if i["via"] == "default_deny":
            store = PolicyStore.default_deny(policies)
        elif i["via"] == "init":
            store = PolicyStore(_policies=policies, default_effect=i["default_effect"])
        else:
            store = PolicyStore(default_effect=i["default_effect"])
            for p in policies:
                store.add_policy(p)
        for name in i["remove"]:
            store.remove_policy(name)
        decisions = [store.check(s, res) for s, res in i["checks"]]
        return {"policies": [p.name for p in store.list_policies()],
                "decisions": [{"allowed": d.allowed, "policy_name": d.policy_name, "reason": d.reason,
                               "denial_message": d.denial_message} for d in decisions]}

    def enforce(i):
        env = {k: v for k, v in os.environ.items() if k != secrets_guard.ALLOW_INSECURE_ENV}
        if i["allow"] is not None:
            env[secrets_guard.ALLOW_INSECURE_ENV] = i["allow"]
        warnings = []
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
            secrets_guard.logger, "warning", lambda m, *a, **k: warnings.append(m % a)
        ):
            try:
                secrets_guard.enforce_credential(service=i["service"], credential=i["credential"],
                                                 env_var=i["env_var"], min_length=i["min_length"])
            except InsecureConfigurationError as e:
                return {"outcome": "raise", "error": type(e).__name__, "message": e.message, "context": e.context}
        return {"outcome": "warn", "warning": warnings[0]} if warnings else {"outcome": "ok"}

    return {
        "policy-check": policy_check,
        "is-weak-secret": lambda i: secrets_guard.is_weak_secret(i["value"], min_length=i["min_length"]),
        "enforce": enforce,
    }


def _llm():
    import typing

    from pydantic import Field, create_model

    from continuum.llm.structured_output import schema_prompt
    from continuum.llm.types import ChatMessage

    types_ = {"str": (str, "x"), "int": (int, 1), "float": (float, 0.5), "bool": (bool, False),
              "list": (list, []), "dict": (dict, {}), "Any": (typing.Any, None)}

    def model(spec):
        fields = {}
        for f in spec["fields"]:
            if f["type"] == "Literal":
                ann, default = typing.Literal[tuple(f["literal"])], f["literal"][0]
            elif f["type"] == "nested":
                ann, default = create_model(spec["nested"], value=(int, ...)), None
            else:
                ann, default = types_[f["type"]]
            if f["kind"] in ("optional_none", "nullable_required"):
                ann = ann | None
            default = {"required": ..., "nullable_required": ..., "optional_none": None, "default": default}[f["kind"]]
            fields[f["name"]] = (ann, Field(default, description=f["description"]))
        return create_model(spec["name"], **fields)

    return {
        "chat-message-to-dict": lambda i: ChatMessage(**i).to_dict(),
        "schema-prompt": lambda i: schema_prompt(model(i)),
        "response-format": lambda i: _generator_module("generate_llm").to_openai_response_format(
            _generator_module("generate_llm").build_response_model(i)),
    }


ADAPTERS["security"] = _security
ADAPTERS["llm"] = _llm


# --- observability (06-WP2) -----------------------------------------------------------------------


def _observability():
    from types import SimpleNamespace

    from langfuse.utils import _convert_usage_input

    from continuum.config import settings
    from continuum.observability.config import ObservabilityConfig
    from continuum.observability.data_redaction import redact_for_telemetry
    from continuum.security.policy import AccessPolicy, PolicyStore
    from continuum.security.policy_context import use_active_policy

    def redact(i):
        store, checked = None, []
        if i["policies"] is not None:
            store = PolicyStore(default_effect=i["default_effect"])
            for p in i["policies"]:
                store.add_policy(AccessPolicy(**p))
            real = store.check
            store.check = lambda s, res: checked.append([s, res]) or real(s, res)
        labels = None if i["labels"] is None else set(i["labels"])
        kw = {} if i["mask_secrets"] is None else {"mask_secrets": i["mask_secrets"]}
        if i["ambient"]:
            ctx = SimpleNamespace(data_labels=set(i["ambient_labels"]))
            with use_active_policy(store, i["subject"] or "agent", ctx):
                return {"result": redact_for_telemetry(i["data"], labels=labels, **kw), "checked": checked}
        out = redact_for_telemetry(i["data"], policy_store=store, subject=i["subject"], labels=labels, **kw)
        return {"result": out, "checked": checked}

    def config(i):
        with mock.patch.multiple(settings, **i["settings"]):
            c = ObservabilityConfig(**i["fields"])
        return {"is_configured": c.is_configured(),
                "provider_config": {p: c.get_provider_config(p) for p in ["langfuse", "vertex", "x"]},
                "langfuse_kwargs": c.to_langfuse_kwargs(), "to_dict": c.to_dict()}

    return {
        "redact-for-telemetry": redact,
        "config": config,
        "usage": lambda i: {k: v for k, v in _convert_usage_input(dict(i)).items() if v is not None},
    }


ADAPTERS["observability"] = _observability


# --- tools (04-WP1) -------------------------------------------------------------------------------


_TOOLS_PRISTINE: dict = {}


def _tools():
    import copy

    from mcp.types import Tool

    from continuum.tools import schema as schema_module
    from continuum.tools.mcp import _clean_tool, _tool_digest
    from continuum.tools.types import MCPToolArtifact, ToolContextState
    from continuum.tools.util import build_namespaced_tool_name, sanitize_name_component

    # Captured once, before any normalisation could have polluted it.
    pristine = _TOOLS_PRISTINE.setdefault("items", copy.deepcopy(schema_module.DEFAULT_ARRAY_ITEMS))

    def digest(i):
        tool = Tool(name="t", description=i["description"], inputSchema=i["inputSchema"])
        cleaned = _clean_tool(tool)
        return {"raw": _tool_digest(tool), "effective": _tool_digest(cleaned),
                "cleaned": {"description": cleaned.description, "inputSchema": cleaned.inputSchema},
                "unchanged": cleaned is tool}

    def normalize(i):
        # Fresh-process output: the shallow DEFAULT_ARRAY_ITEMS.copy() otherwise leaks between calls.
        schema_module.DEFAULT_ARRAY_ITEMS = copy.deepcopy(pristine)
        return schema_module.normalize_schema_for_llm(i["schema"], strict=i["strict"])

    def artifact(i):
        a = MCPToolArtifact.from_dict(i)
        return {"to_dict": a.to_dict(), "has_widget": a.has_widget(), "widget_template": a.get_widget_template()}

    def state(i):
        s = ToolContextState()
        for op in i["ops"]:
            s.set(*op)
        out = {"to_dict": copy.deepcopy(s.to_dict()), "prompt": s.to_prompt_context(),
               "prompt_excluding": s.to_prompt_context(exclude_namespaces=set(i["exclude"])),
               "is_empty": s.is_empty()}
        out["from_dict_to_dict"] = copy.deepcopy(ToolContextState.from_dict(copy.deepcopy(s.to_dict())).to_dict())
        s.clear_run_scoped()
        out["after_clear_run"] = s.to_dict()
        return out

    def pin_file(i):
        import tempfile
        from pathlib import Path

        from continuum.tools.pinning import load_pins, save_pins, snapshot_tool_digests

        pins = {n: snapshot_tool_digests(n, [Tool(**t) for t in ts]) for n, ts in i["servers"].items()}
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "tool-pins.json"
            save_pins(path, pins)
            return {"pins": pins, "file": path.read_text(encoding="utf-8"), "loaded": load_pins(path)}

    def load_pins_case(i):
        import tempfile
        from pathlib import Path

        from continuum.tools import pinning

        warned = []
        original = pinning.logger.warning
        pinning.logger.warning = lambda *a, **k: warned.append(a)
        try:
            with tempfile.TemporaryDirectory() as d:
                path = Path(d) / "tool-pins.json"
                path.write_text(i["text"], encoding="utf-8")
                return {"pins": pinning.load_pins(path), "warned": bool(warned)}
        finally:
            pinning.logger.warning = original

    def exact_numbers(i):
        import tempfile
        from pathlib import Path

        from continuum.tools.pinning import load_pins, save_pins, snapshot_tool_digests

        tool = Tool.model_validate_json(i["tool_text"])
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "tool-pins.json"
            save_pins(path, {"thermo": snapshot_tool_digests("thermo", [tool])})
            file = path.read_text(encoding="utf-8")
            if i["bom"]:
                path.write_bytes(b"\xef\xbb\xbf" + file.encode("utf-8"))
            loaded = load_pins(path)
            save_pins(path, loaded)
            return {"raw": _tool_digest(tool), "effective": _tool_digest(_clean_tool(tool)), "file": file,
                    "loaded_servers": sorted(loaded), "resaved": path.read_text(encoding="utf-8")}

    def catalog_review(i):
        from continuum.tools.pinning import (
            diff_catalogs,
            format_catalog_diff,
            format_tool_catalog,
            snapshot_tool_digests,
        )

        current = [Tool(**t) for t in i["current"]]
        diffs = diff_catalogs(snapshot_tool_digests(i["server"], [Tool(**t) for t in i["approved"]]),
                              snapshot_tool_digests(i["server"], current))
        return {"catalog": format_tool_catalog(i["server"], current),
                "diffs": [[d.name, d.status, d.hidden_char_delta] for d in diffs],
                "diff_text": format_catalog_diff(i["server"], diffs, pin_path=i["pin_path"])}

    def extract_content(i):
        from mcp.types import ContentBlock
        from pydantic import TypeAdapter

        from continuum.tools.util import MCPUtil

        plain = ("widget", "ui", "custom", "embedded")  # not MCP models: passed through as dicts
        items = [it if it["type"] in plain else TypeAdapter(ContentBlock).validate_python(it)
                 for it in copy.deepcopy(i["items"])]
        return {"text": MCPUtil._extract_mcp_content(items),
                "dumped": [m.model_dump(mode="json") if hasattr(m, "model_dump") else m for m in items]}

    return {
        "pin-file": pin_file,
        "load-pins": load_pins_case,
        "exact-numbers": exact_numbers,
        "catalog-review": catalog_review,
        "tool-digest": digest,
        "naming": lambda i: {"sanitized": sanitize_name_component(i["server"]),
                             "key": build_namespaced_tool_name(i["server"], i["tool"])},
        "normalize-schema": normalize,
        "validate-arguments": lambda i: schema_module.validate_arguments_against_schema(
            i["schema"], i["arguments"], tool_name=i["tool_name"]),
        "artifact-to-dict": artifact,
        "context-state": state,
        "extract-mcp-content": extract_content,
    }


ADAPTERS["tools"] = _tools


# --- headroom (03-WP6) ----------------------------------------------------------------------------


def _headroom():
    import asyncio
    import copy

    from continuum.llm.headroom.client import _compact_messages
    from continuum.llm.headroom.compressor import RETRIEVE_TOOL, HeadroomCompressor, _scan_marker_hashes

    return {
        "retrieve-tool": lambda i: RETRIEVE_TOOL,
        "scan-marker-hashes": lambda i: sorted(_scan_marker_hashes(i)),
        "compact-messages": _compact_messages,
        "unissued-retrieve": lambda i: asyncio.run(HeadroomCompressor(None).resolve_retrieve(i["hash"])),
        "restore-retrieve-results": lambda i: HeadroomCompressor._restore_retrieve_results(
            i["original"], copy.deepcopy(i["compressed"])),
    }


ADAPTERS["headroom"] = _headroom


# --- llm-openai (03-WP4) --------------------------------------------------------------------------


def _llm_openai():
    import httpx

    from continuum.llm import timing_probe as tp
    from continuum.llm.config import LLMConfig
    from continuum.llm.providers.gateway_provider import GatewayProvider
    from continuum.llm.providers.gemini_provider import GeminiProvider
    from continuum.llm.providers.openai_provider import OpenAIProvider

    def openai(i):
        provider = OpenAIProvider(api_key="sk-test")
        OpenAIProvider._unsupported_params.clear()
        if i["learned"]:
            OpenAIProvider._unsupported_params[provider._normalize_model(i["config"]["model"])] = set(i["learned"])
        try:
            return provider._build_kwargs(LLMConfig(**i["config"]), i["tools"], i["tool_choice"],
                                          enforce_schema=i["enforce_schema"])
        finally:
            OpenAIProvider._unsupported_params.clear()

    def gateway(i):
        OpenAIProvider._unsupported_params.clear()
        gw = GatewayProvider(gateway_url="http://gw.test/v1", api_key="k", router_mode=i["router_mode"])
        return gw._build_kwargs(LLMConfig(**i["config"]), i["tools"], i["tool_choice"],
                                enforce_schema=i["enforce_schema"])

    def parse(i):
        resp = httpx.Response(200, headers=i["headers"], content=i["usage_body"].encode())
        return {"timing": tp._parse_timing(i["timing_header"]), "usage": tp._parse_usage(resp),
                "routing": tp._parse_routing(resp.headers)}

    return {
        "request-openai": openai,
        "request-gemini": lambda i: GeminiProvider(api_key="sk-test")._build_kwargs(
            LLMConfig(**i["config"]), i["tools"], i["tool_choice"]),
        "request-gateway": gateway,
        "timing-describe": lambda i: tp._describe_request(
            httpx.Request("POST", "https://gw.test/v1/chat/completions", content=i["body"].encode())),
        "timing-parse": parse,
    }


ADAPTERS["llm-openai"] = _llm_openai


# --- observability-metrics (06-WP6) ---------------------------------------------------------------


def _observability_metrics():
    import asyncio
    import builtins

    from continuum.observability import metrics as M

    def collector(ops):
        mc = M.MetricsCollector()
        for op in ops:
            kind, name = op[0], op[1]
            if kind == "latency":
                mc.record_latency(name, op[2])
            elif kind == "open_latency":
                mc._latencies.append(M.LatencyMetric(name=name, start_time=0))
            elif kind == "tokens":
                mc.track_tokens(name, **op[2])
            elif kind == "error":
                mc.track_error(name, getattr(builtins, op[2])(op[3]))
            elif kind == "metric":
                mc.record_metric(name, op[2])
            else:
                mc.increment(name, *op[2:])
        return mc

    def frozen(now_ms):
        now = EPOCH + dt.timedelta(milliseconds=now_ms)

        class Frozen(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return now

        return mock.patch.object(M, "datetime", Frozen)

    def statsd(i):
        # Patch inside the running loop: the loop's own self-pipe needs the real socket.socket.
        async def export():
            with mock.patch("socket.socket") as sock:
                await M.StatsD_Exporter(prefix=i["prefix"]).export(collector(i["ops"]).get_summary())
            return sock.return_value.sendto.call_args.args[0].decode()

        return asyncio.run(export())

    def json_file(i):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "sub", "metrics.json")
            if i["existing"] is not None:
                os.makedirs(os.path.dirname(path))
                Path(path).write_text(i["existing"])
            with frozen(i["now_ms"]):
                asyncio.run(M.JSONFileExporter(path, append=i["append"], pretty=i["pretty"]).export(
                    collector(i["ops"]).get_summary()))
            return Path(path).read_text()

    def report_to_trace(i):
        calls = []

        class Trace:
            def __getattr__(self, method):
                return lambda **kw: calls.append([method, kw])

        with frozen(i["now_ms"]):
            collector(i["ops"]).report_to_trace(Trace(), **i["flags"])
        return calls

    return {
        "summary": lambda i: collector(i["ops"]).get_summary(),
        "prometheus": lambda i: M.PrometheusExporter("http://localhost:9091")._format_prometheus_metrics(
            collector(i["ops"]).get_summary()),
        "statsd": statsd,
        "json-file": json_file,
        "report-to-trace": report_to_trace,
    }


ADAPTERS["observability-metrics"] = _observability_metrics


# --- untrusted-content, context-window, llm-anthropic (03-WP5) ----------------------------------


def _untrusted_content():
    from continuum.llm.untrusted_content import (
        fence_untrusted,
        harden_untrusted_tool_content,
        strip_hidden_chars,
    )

    return {
        "strip-hidden-chars": lambda i: strip_hidden_chars(i["text"]),
        "fence-untrusted": lambda i: fence_untrusted(i["content"], i["tag"]),
        "harden": lambda i: harden_untrusted_tool_content(
            i["messages"], add_system_instruction=i["add_system_instruction"]),
    }


def _context_window():
    from continuum.llm.context_window import ContextWindowManager, TruncationStrategy

    class NoApi(ContextWindowManager):
        def _fetch_gemini_limits(self, model):
            return None

    def truncate(i):
        strategy = TruncationStrategy(i["strategy"]) if i["strategy"] else None
        got, res = NoApi().truncate_messages(i["messages"], i["model"], strategy, i["buffer"])
        return {"messages": got, "result": res.to_dict()}

    return {
        "count-tokens": lambda i: NoApi().count_tokens(i["messages"], i["model"]),
        "model-limits": lambda i: NoApi(default_buffer_percent=i["default_buffer_percent"])
        .get_model_limits(i["model"], i["buffer"]).to_dict(),
        "truncate": truncate,
    }


def _llm_anthropic():
    import copy

    from continuum.llm.config import LLMConfig
    from continuum.llm.providers.anthropic_provider import AnthropicProvider

    def split(i):
        system, messages = AnthropicProvider(api_key="sk-test")._split_messages(copy.deepcopy(i["messages"]))
        return {"system": system, "messages": messages}

    def request(i):
        AnthropicProvider._temp_unsupported.clear()
        provider = AnthropicProvider(api_key="sk-test")
        if i["learned"]:
            AnthropicProvider._temp_unsupported.add(provider._normalize_model(i["config"]["model"]))
        try:
            return provider._build_kwargs(copy.deepcopy(i["messages"]), LLMConfig(**i["config"]), i["tools"],
                                          i["tool_choice"], enforce_schema=i["enforce_schema"])
        finally:
            AnthropicProvider._temp_unsupported.clear()

    return {"split-messages": split, "request": request}


ADAPTERS["untrusted-content"] = _untrusted_content
ADAPTERS["context-window"] = _context_window
ADAPTERS["llm-anthropic"] = _llm_anthropic


# --- agent (01-WP1) -------------------------------------------------------------------------------


def _agent():
    import continuum.agent.exceptions as exc
    from continuum.agent import types as t
    from continuum.agent.utils.circuit_breaker import CircuitBreakerOpen
    from continuum.exceptions import PolicyDeniedError

    iso = dt.datetime.fromisoformat

    def summary(i):
        s = t.ToolExecutionSummary()
        for op in i["ops"]:
            if op["op"] == "add":
                s.add_tool_execution(op["tool_name"], op["latency_ms"], op["server_name"], op["success"], op["error"])
            else:
                s.set_auth_info(op["jwt_expiry"], op["api_key_id"], op["token_type"], **op["extra"])
        return s.to_dict()

    def response(i):
        kw = {**i, "status": t.ResponseStatus(i["status"]), "usage": t.TokenUsage.from_dict(i["usage"]),
              "handoff": t.HandoffData.from_dict(i["handoff"]) if i["handoff"] else None,
              "created_at": iso(i["created_at"]), "completed_at": iso(i["completed_at"]) if i["completed_at"] else None}
        return json.dumps(t.AgentResponse(**kw).to_dict())

    def event(i):
        return json.dumps(t.AgentEvent(**{**i, "type": t.EventType(i["type"]), "timestamp": iso(i["timestamp"])}).to_dict())

    def run_context(i):
        ctx = t.RunContext(**{**i, "handoff_chain": [t.HandoffData.from_dict(h) for h in i["handoff_chain"]],
                              "usage": t.TokenUsage.from_dict(i["usage"]), "data_labels": set(i["data_labels"])})
        return json.dumps(ctx.to_dict())

    def exception(i):
        kw = dict(i["kwargs"])
        if "original_error" in kw:
            kw["original_error"] = {"ValueError": ValueError, "KeyError": KeyError,
                                    "RuntimeError": RuntimeError}[kw["original_error"]["type"]](kw["original_error"]["message"])
        e = getattr(exc, i["cls"])(**kw)
        resp = t.AgentResponse.error_response(e, agent_name="a", run_id="r")
        return {"name": type(e).__name__, "message": e.message, "str": str(e), "context": e.context,
                "policy_denied": isinstance(e, PolicyDeniedError),
                "error_response": {"content": resp.content, "error": resp.error, "error_type": resp.error_type}}

    return {
        "run-state": lambda i: json.dumps(t.RunState.from_dict(i).to_dict()),
        "handoff-data": lambda i: json.dumps(t.HandoffData.from_dict(i).to_dict()),
        "token-usage-add": lambda i: t.TokenUsage.from_dict(i["a"]).add(t.TokenUsage.from_dict(i["b"])).to_dict(),
        "tool-summary": summary,
        "agent-response": response,
        "agent-event": event,
        "run-context": run_context,
        "exceptions": exception,
        "ids": lambda i: (t.generate_run_id if i["kind"] == "run" else t.generate_handoff_id)(),
        "circuit-breaker-open": lambda i: str(CircuitBreakerOpen(i["remaining_cooldown"])),
        "handoff-tool": lambda i: t.Handoff(i["target_agent"], i["description"]).to_tool_definition(),
        **_agent_base(),
    }


def _agent_base():  # 01-WP2
    from continuum.agent.base import BaseAgent, _SafeFormatMap
    from continuum.agent.config import AgentConfig

    def posture(i):
        BaseAgent(name="agent-x", model="m", tools=i["tools"], config=AgentConfig(model="m", strict_security=True))
        return "ok"

    def config_dicts(i):
        import sys

        gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
        if gen not in sys.path:
            sys.path.insert(0, gen)
        from generate_agent_base import build_config

        return build_config(i)

    return {
        "agent-name": lambda i: {"name": BaseAgent(name=i["name"], model="m").name},
        "security-posture": posture,
        "format-map": lambda i: i["template"].format_map(_SafeFormatMap(i["vars"])),
        "config-dicts": config_dicts,
    }


ADAPTERS["agent"] = _agent


def _tool_attention():  # 04-WP5
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    from generate_tool_attention import route_case

    from continuum.tools.tool_attention.registry import _tool_summary
    from continuum.tools.tool_attention.router import _build_summary_text, _extract_user_query

    return {
        "tool-summary": lambda i: list(_tool_summary(i)),
        "summary-text": _build_summary_text,
        "user-query": _extract_user_query,
        "route": route_case,
    }


ADAPTERS["tool-attention"] = _tool_attention


def _handoff():  # 02-WP3
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    from generate_handoff import ADAPTERS as HANDOFF

    return HANDOFF


ADAPTERS["handoff"] = _handoff


def _agent_execution():  # 01-WP4
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    from generate_agent_execution import ADAPTERS as AGENT_EXECUTION

    return AGENT_EXECUTION


ADAPTERS["agent-execution"] = _agent_execution


def _workflow():  # 02-WP4
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    from generate_workflow import ADAPTERS as WORKFLOW

    return WORKFLOW


ADAPTERS["workflow"] = _workflow


def _workflow_concurrent():  # 02-WP5
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    from generate_workflow_concurrent import ADAPTERS as WORKFLOW_CONCURRENT

    return WORKFLOW_CONCURRENT


ADAPTERS["workflow-concurrent"] = _workflow_concurrent


def _workflow_iterative():  # 02-WP6
    import sys

    gen = str(Path(__file__).resolve().parents[2] / "generators" / "python")
    if gen not in sys.path:
        sys.path.insert(0, gen)
    from generate_workflow_iterative import ADAPTERS as WORKFLOW_ITERATIVE

    return WORKFLOW_ITERATIVE


ADAPTERS["workflow-iterative"] = _workflow_iterative


# --- runner ---------------------------------------------------------------------------------------


def _cases():
    for area_dir in sorted(p for p in FIXTURES.iterdir() if p.is_dir()):
        for path in sorted(area_dir.rglob("*.json")):
            data = json.loads(path.read_text())
            name = path.relative_to(area_dir).with_suffix("").as_posix()
            for c in data if isinstance(data, list) else [data]:
                yield pytest.param(area_dir.name, name, c, id=c["id"])


def _ordered(v):
    if isinstance(v, dict):
        return {"entries": [[k, _ordered(x)] for k, x in v.items()]}  # a dict never equals a list of pairs
    if isinstance(v, list):
        return [_ordered(x) for x in v]
    return v


def _same(compare: str, actual, expected) -> bool:
    if compare == "bytes":
        return isinstance(actual, str) and actual == expected
    if compare == "json":
        return actual == expected
    if compare == "json-ordered":
        return _ordered(actual) == _ordered(expected)
    if compare == "regex":
        return isinstance(actual, str) and re.search(expected, actual) is not None
    raise NotImplementedError(f"compare mode {compare!r} needs an area comparator")


@pytest.mark.parametrize(("area", "name", "case"), list(_cases()))
def test_case(area: str, name: str, case: dict) -> None:
    if area not in ADAPTERS:
        pytest.skip(f"no Python adapter for area {area!r}")
    adapter = ADAPTERS[area]().get(name)
    assert adapter is not None, f"no Python adapter for {area}/{name}"
    try:
        actual = adapter(case["input"])
    except Exception as e:
        actual = {"error": type(e).__name__, "message": str(e)}
        expected = case["expected"]
        if isinstance(expected, dict) and set(expected) <= {"error", "message"}:
            assert actual["error"] == expected["error"]
            assert "message" not in expected or actual["message"] == expected["message"]
            return
        raise
    assert _same(case["compare"], actual, case["expected"]), case["id"]
