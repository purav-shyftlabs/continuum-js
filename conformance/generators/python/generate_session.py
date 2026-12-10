"""Generate conformance/fixtures/session/*.json from the real continuum.session (spec 08 section 4.3.1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_session.py
"""

from __future__ import annotations

import json
import re
import uuid

from _common import FIXTURES, case, error, rand_iso, run
from generate_pycompat import WHITESPACE, rand_key, rand_str, rand_value

from continuum.session.config import SessionConfig
from continuum.session.identity import compute_session_id, hash_key, legacy_session_id
from continuum.session.providers.redis import RedisSessionProvider
from continuum.session.types import SessionMessage, SessionMetadata

OUT = FIXTURES
N = 120
ID_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.@|"
INVISIBLE = ["​", "‌", "‍", "⁠", "﻿"]
UUID4_RE = "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"


def rand_id(r):
    """A user or conversation id: mostly valid, with padding, bad characters or excess length."""
    roll = r.random()
    if roll < 0.08:
        return r.choice([None, "", " ", "​"])
    s = "".join(r.choice(ID_CHARS) for _ in range(r.randint(1, 24)))
    if roll < 0.2:
        s = "".join(r.choice(WHITESPACE + INVISIBLE) for _ in range(2)) + s + r.choice(WHITESPACE)
    elif roll < 0.3:
        i = r.randint(0, len(s))
        s = s[:i] + r.choice([":", "/", " ", "*", "é", "\n", "#"]) + s[i:]
    elif roll < 0.35:
        s = s * (129 // len(s) + 1)
    return s


def gen_identity(r):
    out = []
    while len(out) < N:
        user, conv = rand_id(r), rand_id(r) if r.random() < 0.6 else None
        sid = r.choice(["explicit-" + rand_str(r, 6), uuid.UUID(int=r.getrandbits(128)).hex]) if r.random() < 0.1 else None
        secret = r.choice([None, "x" * 32, rand_str(r, 40), "".join(r.choice("0123456789abcdef") for _ in range(64))])
        inp = {"session_id": sid, "user_id": user, "conversation_id": conv, "secret": secret}
        try:
            got = compute_session_id(sid, user, conv, secret=secret)
            legacy = legacy_session_id(sid, user, conv)
            if sid is None and legacy is None:
                continue  # random id: covered by identity-anonymous
            expected = {"session_id": got, "legacy": legacy}
        except Exception as e:  # InvalidIdentifierError
            expected = error(e)
        out.append(case("session", "identity-vectors", len(out), "derive", "json", inp, expected))
    return out


def gen_identity_anonymous(r):
    out = []
    for i in range(20):
        inp = {"session_id": None, "user_id": r.choice([None, "", " ", "​\t"]),
               "conversation_id": r.choice([None, "", rand_id(r) or "conv-1"]), "secret": r.choice([None, "x" * 32])}
        try:
            got = compute_session_id(None, inp["user_id"], inp["conversation_id"], secret=inp["secret"])
            assert re.fullmatch(UUID4_RE, got)
            expected = UUID4_RE
        except Exception as e:
            expected = error(e)
        out.append(case("session", "identity-anonymous", i, "derive", "regex", inp, expected,
                        "no user id: a random uuid4, never hashed, no legacy id"))
    return out


def utf8_str(r, max_len):
    """rand_str without lone surrogates (Python cannot UTF-8 encode them; TS would write U+FFFD)."""
    while True:
        s = rand_str(r, max_len)
        try:
            s.encode("utf-8")
            return s
        except UnicodeEncodeError:
            pass


def gen_hash_key(r):
    # The two spec 05 section 3.2 vectors first, then generated keys and secrets (any Unicode).
    pairs = [("u:alice", "x" * 32), ("c:conv-1:u:bob", "d27d3f15bdd2236ac32c8333ddc38b0546f49a7db0276293b93ae4174d597641")]
    while len(pairs) < 60:
        key = r.choice(["u:" + utf8_str(r, 20), f"c:{utf8_str(r, 12)}:u:{utf8_str(r, 12)}", utf8_str(r, 40)])
        pairs.append((key, r.choice(["x" * 32, utf8_str(r, 64), "".join(r.choice("0123456789abcdef") for _ in range(64))])))
    return [case("session", "hash-key", i, "derive", "bytes", {"plaintext_key": k, "secret": s}, hash_key(k, s),
                 "s_ + HMAC-SHA256(utf8(secret), utf8(key)) hex[:32]") for i, (k, s) in enumerate(pairs)]


def shuffled(r, d: dict) -> dict:
    items = list(d.items())
    r.shuffle(items)
    return dict(items)


def gen_metadata(r):
    out = []
    for i in range(N):
        d = {"session_id": rand_str(r, 20), "created_at": rand_iso(r), "last_accessed_at": rand_iso(r)}
        for k in ("user_id", "agent_id", "conversation_id"):
            if r.random() < 0.7:
                d[k] = r.choice([None, rand_str(r, 12)])
        if r.random() < 0.8:
            d["message_count"] = r.randint(0, 10**6)
        if r.random() < 0.7:
            d["custom"] = {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 4))}
        expected = json.dumps(SessionMetadata.from_dict(d).to_dict())
        out.append(case("session", "metadata", i, "roundtrip", "bytes", shuffled(r, d), expected,
                        "from_dict then json.dumps(to_dict()), the Redis :metadata value"))
    return out


def rand_function(r):
    f = {"name": rand_str(r, 10), "arguments": json.dumps({rand_key(r): rand_value(r, 2)})}
    if r.random() < 0.3:
        f["thought_signature"] = rand_str(r, 16)  # provider extra, kept by FunctionCall.to_dict
    return f


def rand_message(r):
    m = {"role": r.choice(["system", "user", "assistant", "tool", "function"])}
    if r.random() < 0.8:
        m["content"] = r.choice([None, rand_str(r, 30)])
    if r.random() < 0.2:
        m["name"] = rand_str(r, 8)
    if r.random() < 0.3:
        m["tool_calls"] = [{"id": "call_" + rand_str(r, 8), "type": "function", "function": rand_function(r)}
                           for _ in range(r.randint(0, 3))]
    if r.random() < 0.2:
        m["tool_call_id"] = "call_" + rand_str(r, 8)
    if r.random() < 0.1:
        m["function_call"] = rand_function(r)
    return m


def gen_messages(r):
    out = []
    for i in range(N):
        d = {"message": rand_message(r), "timestamp": rand_iso(r)}
        if r.random() < 0.6:
            d["metadata"] = {rand_key(r): rand_value(r, 1) for _ in range(r.randint(0, 3))}
        if r.random() < 0.05:
            d["timestamp"] = r.choice([None, 1700000000])
        try:
            expected = json.dumps(SessionMessage.from_dict(d).to_dict())
        except Exception as e:
            expected = error(e)
        out.append(case("session", "messages", i, "roundtrip", "bytes", shuffled(r, d), expected,
                        "from_dict then json.dumps(to_dict()), one :messages list entry"))
    return out


def gen_keys(r):
    out = []
    for i in range(40):
        prefix = r.choice(["continuum:session", "session", "app:" + rand_str(r, 6), rand_str(r, 10)])
        sid = r.choice([rand_str(r, 12), "u:" + rand_str(r, 6), "s_" + "%032x" % r.getrandbits(128)])
        ttl = r.choice([None, 1, 60, 3600, 86400 * 30, r.randint(1, 10**7)])  # null: the default
        config = SessionConfig(key_prefix=prefix) if ttl is None else SessionConfig(key_prefix=prefix, ttl_seconds=ttl)
        provider = RedisSessionProvider(config, auto_initialize=False)
        expected = {"metadata": provider._get_metadata_key(sid), "messages": provider._get_session_key(sid),
                    "ttl_seconds": config.ttl_seconds}
        out.append(case("session", "keys", i, "derive", "json-ordered", {"key_prefix": prefix, "session_id": sid, "ttl_seconds": ttl},
                        expected, "metadata is a STRING, messages a LIST (RPUSH order); both carry the TTL"))
    return out


# --- provider cases (05-WP6): migration, malformed list entries, sliding window -------------------
# Run through the real providers: "redis" over one shared fakeredis store (as the SDK's own tests
# do), "memory" over one shared dict. Timestamps are left out of the expectations (they are "now").

def provider(kind, store, **cfg):
    import fakeredis.aioredis  # noqa: F401  (the redis double; fails loudly when missing)

    from continuum.session.providers.memory import MemorySessionProvider

    config = SessionConfig(enabled=True, redis_host="localhost", **cfg)
    if kind == "memory":
        p = MemorySessionProvider(config)
        p._store = store
        return p
    p = RedisSessionProvider(config, auto_initialize=False)
    p._redis = store
    p._initialized = True
    return p


def new_store(kind):
    import fakeredis.aioredis

    return {} if kind == "memory" else fakeredis.aioredis.FakeRedis(decode_responses=True)


def _secret_cfg(secret):
    return {"hash_session_ids": secret is not None, "session_id_secret": secret}


async def _migration(i):
    from continuum.llm.types import ChatMessage

    store = new_store(i["provider"])
    hashed = provider(i["provider"], store, **_secret_cfg(i["secret"]))
    legacy = provider(i["provider"], store)
    args = {"user_id": i["user_id"], "conversation_id": i["conversation_id"]}
    if i["existing"] is not None:  # the hashed session was already in use before the legacy write
        sid = await hashed.get_or_create_session(**args)
        for m in i["existing"]:
            await hashed.add_message(sid, ChatMessage(**m))
    old = await legacy.get_or_create_session(**args)
    for m in i["legacy"]:
        await legacy.add_message(old, ChatMessage(**m))
    sid = await hashed.get_or_create_session(**args)
    meta = await hashed.get_session_metadata(sid)
    return {
        "session_id": sid,
        "messages": [m.to_dict() for m in await hashed.get_messages(sid)],
        "metadata": {"session_id": meta.session_id, "user_id": meta.user_id,
                     "conversation_id": meta.conversation_id, "message_count": meta.message_count},
        "legacy_id": old,
        "legacy_remains": old != sid and await legacy.get_session_metadata(old) is not None,
    }


async def _malformed(i):
    store = new_store("redis")
    p = provider("redis", store)
    sid = await p.get_or_create_session(session_id="malformed")
    for entry in i["entries"]:
        await store.rpush(p._get_session_key(sid), entry)
    return {"messages": [m.to_dict() for m in await p.get_messages(sid, i["limit"])],
            "llen": (await p.get_session_metadata(sid)).message_count}


async def _window(i):
    from continuum.llm.types import ChatMessage

    p = provider(i["provider"], new_store(i["provider"]), max_messages=i["max_messages"],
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


def _valid_id(r):
    return "".join(r.choice(ID_CHARS) for _ in range(r.randint(1, 20)))


def gen_provider_migration(r):
    import asyncio

    out = []
    for i in range(60):
        inp = {
            "provider": r.choice(["memory", "redis"]),
            "user_id": _valid_id(r),
            "conversation_id": r.choice([None, _valid_id(r)]),
            "secret": r.choice([None, "%064x" % r.getrandbits(256), "%064x" % r.getrandbits(256)]),
            "legacy": [rand_message(r) for _ in range(r.randint(0, 4))],
            "existing": None if r.random() < 0.75 else [rand_message(r) for _ in range(r.randint(0, 2))],
        }
        out.append(case("session", "provider-migration", i, "roundtrip", "json", inp, asyncio.run(_migration(inp)),
                        "legacy plaintext session moved under its HMAC id on first touch (memory and redis)"))
    return out


def _entry(r):
    valid = {"message": rand_message(r), "timestamp": rand_iso(r)}
    if r.random() < 0.3:
        valid["metadata"] = {rand_key(r): rand_value(r, 1)}
    bad = r.choice([
        "THIS IS NOT JSON {{{", "null", "[1]", '"str"', "5", "{}", "",
        json.dumps({"message": {"role": "robot", "content": "x"}, "timestamp": rand_iso(r)}),
        json.dumps({"message": rand_message(r)}),
        json.dumps({"message": rand_message(r), "timestamp": 1700000000}),
        json.dumps({"message": rand_message(r), "timestamp": "yesterday"}),
        json.dumps({"message": "hello", "timestamp": rand_iso(r)}),
        json.dumps({"message": rand_message(r), "timestamp": rand_iso(r), "metadata": None}),
        json.dumps({"timestamp": rand_iso(r)}),
    ])
    return json.dumps(valid) if r.random() < 0.55 else bad


def gen_provider_malformed(r):
    import asyncio

    out = []
    for i in range(60):
        inp = {"entries": [_entry(r) for _ in range(r.randint(0, 8))], "limit": r.choice([None, 0, -1, 1, 2, 3, 10])}
        out.append(case("session", "provider-malformed", i, "roundtrip", "json", inp, asyncio.run(_malformed(inp)),
                        "malformed :messages entries are skipped; LLEN still counts them"))
    return out


def gen_provider_window(r):
    import asyncio

    out = []
    for i in range(60):
        inp = {
            "provider": r.choice(["memory", "redis"]),
            "max_messages": r.randint(1, 8),
            "trim_count": r.choice([0, 1, 2, 3, 5, 10, r.randint(0, 12)]),
            "strategy": r.choice(["sliding_window", "sliding_window", "error"]),
            "n": r.randint(0, 20),
            "roles": r.choice([["user"], ["user", "assistant"], ["assistant", "user", "tool"]]),
            "limit": r.choice([None, None, 1, 2, 4]),
        }
        out.append(case("session", "provider-window", i, "roundtrip", "json", inp, asyncio.run(_window(inp)),
                        "message limit: sliding window (LTRIM / del[:trim]) or SessionMessageLimitError"))
    return out


GENERATORS = {
    "identity-vectors": gen_identity,
    "identity-anonymous": gen_identity_anonymous,
    "hash-key": gen_hash_key,
    "metadata": gen_metadata,
    "messages": gen_messages,
    "keys": gen_keys,
    "provider-migration": gen_provider_migration,
    "provider-malformed": gen_provider_malformed,
    "provider-window": gen_provider_window,
}


def main() -> None:
    run(GENERATORS, OUT, "session")


if __name__ == "__main__":
    main()
