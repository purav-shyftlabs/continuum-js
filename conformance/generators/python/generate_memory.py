"""Generate conformance/fixtures/memory/{scopes,config}/*.json from the real continuum.memory (05-WP2/WP3).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_memory.py

Each scopes/build case builds a MemoryScope one way (constructor, a factory or from_isolation_mode)
and records every derived value; scopes/registry cases look up scope definitions. Both register the
same custom scopes first (idempotent), listed in each case's input. config/to-mem0-config cases
build a MemoryConfig from generated fields under a generated environment (fake keys, HOME) and
gateway settings, and record MemoryConfig.to_mem0_config() in key order, or the error it raises.
"""

from __future__ import annotations

import os

from _common import FIXTURES, case, error, run
from generate_pycompat import rand_key, rand_str

from continuum.memory.scopes import (
    MemoryScope,
    get_scope_definition,
    is_scope_registered,
    list_scopes,
    register_scope,
)

OUT = FIXTURES
N = 150
BUILTIN = ("user_id", "agent_id", "conversation_id")
# Custom scopes: required custom/built-in field, default identifiers (with a custom key), a falsy
# default, and one with neither.
REGISTER = [
    {"name": "team", "required_field": "team_id", "description": "Memories isolated per team", "default_identifier": None},
    {"name": "org", "required_field": "org_id", "description": "", "default_identifier": None},
    {"name": "global", "required_field": None, "description": "Global memories", "default_identifier": {"agent_id": "global"}},
    {"name": "tenant", "required_field": None, "description": "", "default_identifier": {"agent_id": "t", "tenant_id": "acme"}},
    {"name": "by_user", "required_field": "user_id", "description": "custom scope on a built-in field", "default_identifier": None},
    {"name": "open", "required_field": None, "description": "", "default_identifier": None},
    {"name": "falsy_default", "required_field": "team_id", "description": "", "default_identifier": {}},
]
MODES = ["shared", "user", "agent", "conversation"] + [d["name"] for d in REGISTER] + ["galaxy"]
VIAS = ["init", "from_identifiers", "from_isolation_mode", "shared", "user", "agent", "conversation"]
VIA_WEIGHTS = [2, 1, 4, 1, 1, 1, 1]


def register_all(defs) -> None:
    for d in defs:
        register_scope(**d)


def capture(fn):
    try:
        return fn()
    except ValueError as e:
        return error(e)


def build(i) -> MemoryScope:
    ids = {k: i[k] for k in BUILTIN}
    via = i["via"]
    if via == "init":
        return MemoryScope(**ids, custom_identifiers=i["custom"])
    if via == "from_identifiers":
        return MemoryScope.from_identifiers(**ids, **i["custom"])
    if via == "from_isolation_mode":
        return MemoryScope.from_isolation_mode(i["mode"], **ids, **i["custom"])
    if via == "shared":
        return MemoryScope.shared()
    return getattr(MemoryScope, via)(i[f"{via}_id"])


def scope_ops(i):
    """Every derived value of the scope the input builds, or the error building it raised."""
    register_all(i["register"])
    try:
        s = build(i)
    except ValueError as e:
        return error(e)
    return {
        "dict": s.to_dict(),
        "identifiers": s.to_identifiers(),
        "metadata": s.to_metadata(),
        "repr": repr(s),
        "str": str(s),
        "is_empty": s.is_empty(),
        "primary": {m: capture(lambda m=m: s.get_primary_identifier(m)) for m in MODES},
        "validate": {m: list(s.validate_for_mode(m)) for m in MODES},
    }


def registry_ops(i):
    register_all(i["register"])
    d = capture(lambda: get_scope_definition(i["name"]).__dict__)
    return {"registered": is_scope_registered(i["name"]), "definition": d, "scopes": list_scopes()}


def rand_id(r):
    roll = r.random()
    if roll < 0.3:
        return None
    if roll < 0.4:
        return r.choice(["", " ", "   ", "​", "\t\n"])
    if roll < 0.44:
        return r.randint(-5, 10**6)  # not a str: nothing checks the type (adversarial GAP tests)
    if roll < 0.47:
        return [rand_str(r, 5) for _ in range(r.randint(0, 2))]
    return rand_str(r, 16) or "x"


def rand_custom(r, allow_builtin: bool):
    keys = ["team_id", "org_id", "tenant_id"] + (list(BUILTIN) if allow_builtin else [])
    out = {}
    for _ in range(r.choice([0, 0, 1, 1, 2, 3])):
        k = r.choice(keys) if r.random() < 0.7 else rand_key(r)
        if k not in ("__proto__", "mode"):  # mode would clash with the positional parameter
            out[k] = rand_id(r) if r.random() < 0.3 else rand_str(r, 10)
    return out


def gen_build(r):
    out = []
    for n in range(N):
        via = r.choices(VIAS, VIA_WEIGHTS)[0]
        inp = {"register": REGISTER, "via": via, "mode": r.choice(MODES) if via == "from_isolation_mode" else None}
        inp.update({k: rand_id(r) for k in BUILTIN})
        inp["custom"] = rand_custom(r, allow_builtin=via == "init")
        out.append(case("memory", "scopes-build", n, "derive", "json-ordered", inp, scope_ops(inp)))
    return out


def gen_registry(r):
    names = [m for m in MODES] + [rand_str(r, 8) for _ in range(10)] + ["", "USER", "__proto__", "constructor"]
    out = []
    for n, name in enumerate(names):
        inp = {"register": REGISTER, "name": name}
        out.append(case("memory", "scopes-registry", n, "derive", "json-ordered", inp, registry_ops(inp)))
    return out


# --- config/to-mem0-config (05-WP3) ---------------------------------------------------------------

# Every environment variable MemoryConfig and the vector-store guard read; None means unset.
MEM0_ENV = [
    "OPENAI_API_KEY", "AZURE_API_KEY", "AZURE_OPENAI_API_KEY", "HUGGINGFACE_API_KEY", "HF_TOKEN",
    "HF_API_KEY", "COHERE_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
    "AZURE_API_VERSION", "OLLAMA_HOST", "VERTEX_PROJECT", "GOOGLE_PROJECT", "VERTEX_LOCATION",
    "ANTHROPIC_API_KEY", "CONTINUUM_ALLOW_INSECURE",
]
# A fixed HOME under the temp root keeps "~" expansion (and the created parent dir) deterministic.
HOME = "/tmp/continuum-conformance-home"
EMBEDDERS = ["openai", "OpenAI", "azure_openai", "azure", "huggingface", "hugging_face", "hf", "ollama",
             "gemini", "vertexai", "vertex_ai", "cohere", "voyage"]
LLM_MODELS = ["gpt-4o-mini", "gpt-4.1", "o3-mini", "o4-mini", "chatgpt-4o-latest", "openai/gpt-4o",
              "gemini/gemini-2.5-flash", "gemini-2.0-flash", "claude-3-5-haiku", "llama3", "mistral/large"]
EMBED_MODELS = ["text-embedding-3-small", "openai/text-embedding-3-large", "nomic-embed-text",
                "models/text-embedding-004", "embed-english-v3.0"]
KEY = "fake-key-0123456789abcdefABCDEF"


def fake(r, prefix):
    tail = "".join(r.choice("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") for _ in range(12))
    return f"{prefix}-{tail}"


def mem0_env(r) -> dict:
    out = {name: (fake(r, name.lower()) if r.random() < 0.35 else None) for name in MEM0_ENV}
    out["CONTINUUM_ALLOW_INSECURE"] = "1" if r.random() < 0.2 else None
    out["HOME"] = HOME
    return out


def mem0_config(r) -> dict:
    remote = r.random() < 0.25
    return {
        "provider": "mem0",
        "enabled": r.random() < 0.9,
        "vector_store_provider": r.choice(["qdrant", "milvus"]),
        "qdrant_host": r.choice(["qdrant.internal.example"] if remote else ["localhost", "qdrant", "127.0.0.1"]),
        "qdrant_port": r.randint(1, 65535),
        "qdrant_api_key": r.choice([None, KEY]),
        "qdrant_collection": r.choice(["orchestrator_memories", "mems"]),
        "milvus_host": r.choice(["zilliz.example"] if remote else ["localhost", "milvus"]),
        "milvus_port": r.randint(1, 65535),
        "milvus_uri": r.choice([None, None, "http://localhost:19530", "https://in03-x.zilliz.example"]),
        "milvus_token": r.choice([None, KEY]),
        "milvus_collection": r.choice(["orchestrator_memories", "mems"]),
        "memory_llm_model": r.choice(LLM_MODELS),
        "memory_llm_temperature": r.choice([0.0, 0.1, 0.25, 0.7, 1.0]),
        "embedder_provider": r.choice(EMBEDDERS),
        "embedder_model": r.choice(EMBED_MODELS),
        "embedding_dims": r.choice([384, 768, 1536, 3072]),
        "embedder_api_key": r.choice([None, None, fake(r, "embed")]),
        "embedder_api_base": r.choice([None, None, "https://gw.example/v1", "http://localhost:11434"]),
        "history_db_path": r.choice(["~/.orchestrator/memory_history.db", "~/h.db",
                                     f"{HOME}/abs/{r.randint(0, 9)}/h.db", "~"]),
        "memory_isolation": r.choice(["shared", "user", "agent", "conversation"]),
        "search_limit": r.randint(1, 20),
        "max_query_chars": r.choice([None, 8000, r.randint(1, 10**5)]),
        "reranker_enabled": r.random() < 0.3,
        "custom_config": r.choice([{}, {}, {"graph_store": {"provider": "neo4j"}},
                                   {"version": "v1.0", "custom_prompt": rand_str(r, 10)}]),
    }


def to_mem0_config(i):
    """MemoryConfig(**config).to_mem0_config() under the case's env and gateway settings."""
    from continuum.config import settings
    from continuum.memory.config import MemoryConfig

    saved_env = {k: os.environ.get(k) for k in i["env"]}
    saved = {k: getattr(settings, k) for k in i["settings"]}
    try:
        for k, v in i["env"].items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        for k, v in i["settings"].items():
            setattr(settings, k, v)
        try:
            return MemoryConfig(**i["config"]).to_mem0_config()
        except Exception as e:  # MemoryConfigurationError, InsecureConfigurationError
            return error(e)
    finally:
        for k, v in saved.items():
            setattr(settings, k, v)
        for k, v in saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def gen_to_mem0(r):
    out = []
    for n in range(60):
        gateway = r.random() < 0.3
        inp = {
            "config": mem0_config(r),
            "env": mem0_env(r),
            "settings": {
                "smart_gateway_url": "https://gateway.example/v1" if gateway or r.random() < 0.1 else None,
                "smart_gateway_api_key": fake(r, "gw") if gateway or r.random() < 0.1 else None,
            },
        }
        out.append(case("memory", "config-to-mem0-config", n, "derive", "json-ordered", inp, to_mem0_config(inp)))
    return out


# --- provider/init-credentials: Mem0Provider init without provider credentials -------------------

# The credential env vars the mem0 clients built at init read. Empty strings are generated too: mem0
# reads `key or os.getenv(...)`, so "" counts as unset.
CRED_ENV = ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY"]
# Embedders and memory LLMs whose clients are built offline with the reference venv's packages.
# Not generated: azure_openai/vertexai/ollama/huggingface/cohere (their packages are not installed,
# or ollama and huggingface reach the network at init).
CRED_EMBEDDERS = ["openai", "OpenAI", "gemini"]
CRED_LLMS = ["gpt-4o-mini", "openai/gpt-4o", "llama3", "gemini/gemini-2.5-flash", "gemini-2.0-flash",
             "claude-3-5-haiku"]


class _OfflineVectorStore:
    def __getattr__(self, _name):
        return lambda *a, **k: None


def init_credentials(i):
    """Mem0Provider(MemoryConfig(**config)) under the case's env and gateway settings, the real mem0
    building its embedder and LLM clients; only the vector store (a network client) is stubbed. The
    result is the init outcome and the provider's log records."""
    import logging

    import mem0.memory.main as mm

    from continuum.config import settings
    from continuum.memory.config import MemoryConfig
    from continuum.memory.providers.mem0 import Mem0Provider

    records = []

    class Grab(logging.Handler):
        def emit(self, record):
            if record.levelno >= logging.WARNING:
                records.append([record.levelname, record.getMessage()])

    log = logging.getLogger("continuum.memory.providers.mem0")
    handler = Grab()
    saved_env = {k: os.environ.get(k) for k in [*i["env"], "OPENAI_ADMIN_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE"]}
    saved = {k: getattr(settings, k) for k in i["settings"]}
    saved_mm = (mm.VectorStoreFactory.create, mm.MEM0_TELEMETRY, mm.capture_event)
    try:
        for k in ("OPENAI_ADMIN_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE"):
            os.environ.pop(k, None)
        for k, v in i["env"].items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        for k, v in i["settings"].items():
            setattr(settings, k, v)
        mm.VectorStoreFactory.create = staticmethod(lambda *a, **k: _OfflineVectorStore())
        mm.MEM0_TELEMETRY = False
        mm.capture_event = lambda *a, **k: None
        log.addHandler(handler)
        try:
            Mem0Provider(MemoryConfig(**i["config"]))
            outcome = {"initialized": True}
        except Exception as e:  # MemoryConfigurationError
            outcome = error(e)
        return {"outcome": outcome, "logs": records}
    finally:
        log.removeHandler(handler)
        mm.VectorStoreFactory.create, mm.MEM0_TELEMETRY, mm.capture_event = saved_mm
        for k, v in saved.items():
            setattr(settings, k, v)
        for k, v in saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def gen_init_credentials(r):
    out = []
    for n in range(80):
        gateway = r.random() < 0.25
        env = {k: r.choice([None, None, "", fake(r, k.lower())]) for k in CRED_ENV}
        env["HOME"] = HOME
        inp = {
            "config": {
                "enabled": True,
                "provider": "mem0",
                "vector_store_provider": "qdrant",
                "qdrant_host": "localhost",
                "memory_llm_model": r.choice(CRED_LLMS),
                "embedder_provider": r.choice(CRED_EMBEDDERS),
                "embedder_model": "text-embedding-3-small",
                "embedding_dims": 1536,
                "embedder_api_key": r.choice([None, None, "", fake(r, "embed")]),
                "embedder_api_base": r.choice([None, None, "https://gw.example/v1"]),
                "history_db_path": f"{HOME}/creds/h.db",
            },
            "env": env,
            "settings": {
                "smart_gateway_url": "https://gateway.example/v1" if gateway or r.random() < 0.15 else None,
                "smart_gateway_api_key": fake(r, "gw") if gateway or r.random() < 0.3 else None,
            },
        }
        out.append(case("memory", "provider-init-credentials", n, "derive", "json", inp, init_credentials(inp)))
    return out


GENERATORS = {
    "scopes/build": gen_build,
    "scopes/registry": gen_registry,
    "config/to-mem0-config": gen_to_mem0,
    "provider/init-credentials": gen_init_credentials,
}

# The Python conformance runner replays these cases through the same function.
ADAPTERS = {"provider/init-credentials": init_credentials}


def main() -> None:
    (OUT / "memory" / "scopes").mkdir(parents=True, exist_ok=True)
    (OUT / "memory" / "config").mkdir(parents=True, exist_ok=True)
    (OUT / "memory" / "provider").mkdir(parents=True, exist_ok=True)
    run(GENERATORS, OUT, "memory")


if __name__ == "__main__":
    main()
