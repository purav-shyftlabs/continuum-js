"""Golden span-input key sets from the real Python 2.1.0 `_get_function_input`.

For every @observe'd method whose TS port reads keyword arguments from an options object, record
the keys Python's span input carries (signature order, receiver dropped) and the JSON defaults that
`apply_defaults` fills in. Run from the repo root:

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        .cache/py/bin/python tests/cross/observability/generate_span_input_keys.py
"""

from __future__ import annotations

import importlib
import inspect
import json
from pathlib import Path

from continuum.observability.decorators import _get_function_input

# span name -> (module, class, method)
SPANS = {
    "execute_handoff": ("continuum.agent.execution.handoff_executor", "HandoffExecutor", "execute_handoff"),
    "save_messages": ("continuum.agent.services.session_service", "SessionService", "save_messages"),
    "retrieve_memories": ("continuum.agent.services.memory_service", "MemoryService", "retrieve_memories"),
    "store_memories": ("continuum.agent.services.memory_service", "MemoryService", "store_memories"),
    "memory_add": ("continuum.memory.providers.mem0", "Mem0Provider", "add"),
    "memory_search": ("continuum.memory.providers.mem0", "Mem0Provider", "search"),
    "session_get_or_create": ("continuum.session.client", "SessionClient", "get_or_create_session"),
    "session_add_message": ("continuum.session.client", "SessionClient", "add_message"),
    "session_get_history": ("continuum.session.client", "SessionClient", "get_conversation_history"),
    "session_get_memories": ("continuum.session.client", "SessionClient", "get_relevant_memories"),
    "session_clear": ("continuum.session.client", "SessionClient", "clear_session"),
    "session_delete": ("continuum.session.client", "SessionClient", "delete_session"),
    "session_get_metadata": ("continuum.session.client", "SessionClient", "get_session_metadata"),
    "session_update_metadata": ("continuum.session.client", "SessionClient", "update_session_metadata"),
    "session_provider_get_or_create": ("continuum.session.providers.redis", "RedisSessionProvider", "get_or_create_session"),
    "session_provider_add_message": ("continuum.session.providers.redis", "RedisSessionProvider", "add_message"),
    "session_provider_get_messages": ("continuum.session.providers.redis", "RedisSessionProvider", "get_messages"),
    "session_provider_get_metadata": ("continuum.session.providers.redis", "RedisSessionProvider", "get_session_metadata"),
    "session_provider_update_metadata": ("continuum.session.providers.redis", "RedisSessionProvider", "update_session_metadata"),
    "session_provider_clear": ("continuum.session.providers.redis", "RedisSessionProvider", "clear_session"),
    "session_provider_delete": ("continuum.session.providers.redis", "RedisSessionProvider", "delete_session"),
    "execute_tool_calls": ("continuum.tools.executor", "ToolExecutor", "execute_tool_calls"),
}


def main() -> None:
    out = {}
    for span, (mod, cls, meth) in SPANS.items():
        fn = getattr(getattr(importlib.import_module(mod), cls), meth)
        params = list(inspect.signature(fn).parameters.values())
        # Bind only the required positional parameters (receiver included) with placeholders.
        args = [object()] + [
            f"<{p.name}>"
            for p in params[1:]
            if p.default is inspect.Parameter.empty and p.kind is not inspect.Parameter.KEYWORD_ONLY
        ]
        captured = _get_function_input(fn, tuple(args), {})
        defaults = {
            k: v for k, v in captured.items() if not (isinstance(v, str) and v == f"<{k}>")
        }
        out[span] = {"keys": list(captured), "defaults": defaults}
    path = Path(__file__).with_name("span-input-keys.json")
    path.write_text(json.dumps(out, indent=2) + "\n")


if __name__ == "__main__":
    main()
