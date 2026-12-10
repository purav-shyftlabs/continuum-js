"""Phase 3 gate, Python side: every agent cassette replays through the REAL Python AgentRunner.

conformance/e2e/agent_e2e.py recorded each scenario (run_stream and run(), plain answer, tools,
tool errors, handoff, provider error, max turns, two-turn sessions); this replays them offline and
checks Python still produces the recorded event sequence, response, session and memory calls.
The TS twin is conformance/runners/ts/agent-e2e.test.ts.

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \\
        .cache/py/bin/python -m pytest -p no:cacheprovider -q conformance/runners/python/test_agent_e2e.py
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "e2e"))
import agent_e2e  # noqa: E402

SPECS = agent_e2e.all_scenarios()


@pytest.mark.parametrize("spec", SPECS, ids=[s["name"] for s in SPECS])
def test_agent_cassette_replays(spec, monkeypatch):
    from continuum.config import settings

    monkeypatch.setattr(settings, "openai_api_key", agent_e2e.KEY)
    monkeypatch.setattr(settings, "smart_gateway_url", None, raising=False)
    asyncio.run(agent_e2e.verify(spec))
