"""Shared setup for the Python interop scripts (spec 08 section 4.4): SDK path, Redis config."""

from __future__ import annotations

import os
import sys
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "conformance" / "generators" / "python")]
_src = os.environ.get("CONTINUUM_PY_SRC", str(ROOT / "reference" / "continuum-python" / "src"))
if _src:
    sys.path.insert(0, _src)

from continuum.agent.trace.store import RedisTraceStore  # noqa: E402
from continuum.session.config import SessionConfig  # noqa: E402
from continuum.session.providers.redis import RedisSessionProvider  # noqa: E402

HOST = os.environ.get("REDIS_HOST", "localhost")
PORT = int(os.environ.get("REDIS_PORT", "6379"))
# The SDK refuses a password-less Redis unless CONTINUUM_ALLOW_INSECURE=1.
PASSWORD = os.environ.get("REDIS_PASSWORD")
MANIFEST = "manifest.json"


def session_provider(prefix: str, secret: str | None) -> RedisSessionProvider:
    config = SessionConfig(
        enabled=True,
        redis_host=HOST,
        redis_port=PORT,
        redis_password=PASSWORD,
        key_prefix=prefix,
        hash_session_ids=secret is not None,
        session_id_secret=secret,
    )
    return RedisSessionProvider(config)


def trace_store(prefix: str) -> RedisTraceStore:
    return RedisTraceStore(host=HOST, port=PORT, password=PASSWORD, prefix=prefix)
