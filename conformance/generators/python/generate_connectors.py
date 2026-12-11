"""Generate conformance/fixtures/connectors/*.json from the real continuum.connectors (spec 04 §3.1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_connectors.py

describe       describe() of the four built-in connectors over generated configs -> the ordered
               dict (the health report body after "status"), secrets masked
to-mem0-block  VectorStoreConnector.to_mem0_block over generated Milvus/Qdrant configs, with and
               without CONTINUUM_ALLOW_INSECURE -> the ordered block, or InsecureConfigurationError
milvus-mode    VectorStoreConnector mode + effective host over generated MILVUS_URI strings that
               urlparse and WHATWG URL read differently ("\\@", "127.1", brackets, NFKC) -> the
               mode and host, or the ValueError urlsplit raises
"""

from __future__ import annotations

import os

from _common import FIXTURES, case, error, run

from continuum.connectors.langfuse import LangfuseConnector
from continuum.connectors.redis import RedisConnector
from continuum.connectors.temporal import TemporalConnector
from continuum.connectors.vector_store import VectorStoreConnector
from continuum.memory.config import MemoryConfig
from continuum.observability.config import ObservabilityConfig
from continuum.session.config import SessionConfig
from continuum.temporal.config import TemporalConfig

OUT = FIXTURES
N = 150

LOCAL = ["localhost", "127.0.0.1", "::1", "redis", "redis-sdk", "milvus", "qdrant", "temporal"]
REMOTE = ["my.redis.cloud", "10.0.0.5", "q.internal.example", "zilliz", "ns.tmprl.cloud", "Host.Example"]
SECRETS = [None, "", "abc", "myredissecret", "x-changeme-x", "ut-strong-secret-0123456789",
           "zztoksecret", "k3y-" + "Ab9" * 6, "é-unicode-secret-ü"]
MILVUS_URIS = [None, None, "", "http://localhost:19530", "https://in03-abc.serverless.cloud.zilliz.com",
               "http://[::1]:19530", "http://MILVUS:19530", "localhost:19530",
               "https://user:pw@Remote.Example:443/db", "tcp://milvus:19530"]
LANGFUSE_HOSTS = ["http://localhost:3000", "https://cloud.langfuse.com", "http://langfuse:3000",
                  "http://127.0.0.1:3000/", "https://LocalHost", "https://eu.example.org", ""]


def host(r):
    return r.choice(LOCAL + REMOTE + [""] * 1)


def memory_config(r) -> dict:
    return {
        "enabled": r.random() < 0.85,
        "vector_store_provider": r.choice(["milvus", "qdrant"]),
        "qdrant_host": host(r),
        "qdrant_port": r.randint(1, 65535),
        "qdrant_api_key": r.choice(SECRETS),
        "qdrant_collection": r.choice(["orchestrator_memories", "mems", "c1"]),
        "milvus_host": r.choice(LOCAL + REMOTE + ["https://in03-x.zilliz.com"]),
        "milvus_port": r.randint(1, 65535),
        "milvus_uri": r.choice(MILVUS_URIS),
        "milvus_token": r.choice(SECRETS),
        "milvus_collection": r.choice(["orchestrator_memories", "mems"]),
        "embedding_dims": r.choice([384, 768, 1536, r.randint(1, 4096)]),
    }


def redis_config(r) -> dict:
    return {
        "enabled": r.random() < 0.85,
        "redis_host": host(r),
        "redis_port": r.randint(1, 65535),
        "redis_password": r.choice(SECRETS),
        "redis_db": r.randint(0, 15),
        "redis_ssl": r.random() < 0.5,
    }


def temporal_config(r) -> dict:
    return {
        "enabled": r.random() < 0.85,
        "host": r.choice(["", f"{host(r)}:{r.randint(1, 65535)}", host(r)]),
        "namespace": r.choice(["default", "prod", "ns-1"]),
        "tls": r.random() < 0.4,
        "api_key": r.choice(SECRETS),
    }


def langfuse_config(r) -> dict:
    return {
        "enabled": r.random() < 0.85,
        "host": r.choice(LANGFUSE_HOSTS),
        "public_key": r.choice(SECRETS),
        "secret_key": r.choice(SECRETS),
    }


BUILD = {
    "redis": (redis_config, lambda c: RedisConnector(SessionConfig(**c))),
    "vector_store": (memory_config, lambda c: VectorStoreConnector(MemoryConfig(**c))),
    "temporal": (temporal_config, lambda c: TemporalConnector(TemporalConfig(**c))),
    "langfuse": (langfuse_config, lambda c: LangfuseConnector(ObservabilityConfig(**c))),
}


def gen_describe(r):
    out = []
    for i in range(N):
        kind = list(BUILD)[i % len(BUILD)]
        make_config, build = BUILD[kind]
        cfg = make_config(r)
        inp = {"connector": kind, "config": cfg}
        out.append(case("connectors", "describe", i, "derive", "json-ordered", inp, build(cfg).describe()))
    return out


def gen_mem0_block(r):
    out = []
    for i in range(N):
        cfg = memory_config(r)
        allow = r.random() < 0.25
        prev = os.environ.pop("CONTINUUM_ALLOW_INSECURE", None)
        if allow:
            os.environ["CONTINUUM_ALLOW_INSECURE"] = "1"
        try:
            expected = VectorStoreConnector(MemoryConfig(**cfg)).to_mem0_block()
        except Exception as e:  # InsecureConfigurationError
            expected = error(e)
        finally:
            os.environ.pop("CONTINUUM_ALLOW_INSECURE", None)
            if prev is not None:
                os.environ["CONTINUUM_ALLOW_INSECURE"] = prev
        inp = {"config": cfg, "allow_insecure": allow}
        out.append(case("connectors", "to-mem0-block", i, "derive", "json-ordered", inp, expected))
    return out


URI_SCHEMES = ["http://", "https://", "tcp://", "HTTP://", "//", "", " \x01http://", "1x://", "h\tttp://"]
URI_USERINFO = ["", "", "user:pw@", "localhost\\@", "a@b@", "[::1]@", "u%40@", "x:[y]@"]
URI_HOSTS = LOCAL + REMOTE + [
    "127.1", "0x7f000001", "2130706433", "LOCALHOST", "localhost.", "[::1]", "[::1", "::1]",
    "[fe80::1%ETH0]", "[v1.x]", "[vZ.x]", "[1.2.3.4]", "[nope]", "x[::1]", "[::1]x",
    "\uff4cocalhost", "a\u2100b", "", "local\nhost",
]
URI_PORTS = ["", ":19530", ":0", ":abc", ":"]
URI_TAILS = ["", "/db", "?x=1", "#f", "\\@db.example.com", "/@db.example.com", "\\@[::1]"]


def gen_milvus_mode(r):
    out = []
    for i in range(N):
        uri = "".join(r.choice(p) for p in (URI_SCHEMES, URI_USERINFO, URI_HOSTS, URI_PORTS, URI_TAILS))
        cfg = {**memory_config(r), "enabled": True, "vector_store_provider": "milvus", "milvus_uri": uri,
               "milvus_token": r.choice([None, None, "", "ut-strong-secret-0123456789"])}
        v = VectorStoreConnector(MemoryConfig(**cfg))
        try:
            expected = {"mode": v.mode.value, "host": v._milvus_effective_host()}
        except ValueError as e:
            expected = error(e)
        out.append(case("connectors", "milvus-mode", i, "derive", "json-ordered", {"config": cfg}, expected))
    return out


GENERATORS = {"describe": gen_describe, "to-mem0-block": gen_mem0_block, "milvus-mode": gen_milvus_mode}


def main() -> None:
    run(GENERATORS, OUT, "connectors")


if __name__ == "__main__":
    main()
