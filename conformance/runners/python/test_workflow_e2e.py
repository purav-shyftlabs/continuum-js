"""Phase 4 gate, Python side: every workflow cassette replays through the REAL Python AgentRunner.

conformance/e2e/workflow_e2e.py recorded one generated scenario per cassette for the 13 workflow
patterns; this replays them offline and checks Python still returns the recorded response and the
same serialized decision trace. The TS twin is conformance/runners/ts/workflow-e2e.test.ts.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \\
        .cache/py/bin/python -m pytest -p no:cacheprovider -q conformance/runners/python/test_workflow_e2e.py
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "e2e"))
import workflow_e2e  # noqa: E402

SPECS = workflow_e2e.all_scenarios()


@pytest.mark.parametrize("spec", SPECS, ids=[s["name"] for s in SPECS])
def test_workflow_cassette_replays(spec, monkeypatch):
    from continuum.agent.trace import config as trace_config
    from continuum.config import settings

    monkeypatch.setattr(settings, "openai_api_key", workflow_e2e.KEY)
    monkeypatch.setattr(settings, "smart_gateway_url", None, raising=False)
    monkeypatch.setattr(settings, "decision_trace_enabled", True)
    monkeypatch.setattr(settings, "decision_trace_detail", "full")
    monkeypatch.setattr(settings, "decision_trace_store", "memory")
    monkeypatch.setattr(settings, "decision_trace_checkpoint", True)
    trace_config.get_trace_store.cache_clear()
    try:
        asyncio.run(workflow_e2e.verify(spec))
    finally:
        trace_config.get_trace_store.cache_clear()
