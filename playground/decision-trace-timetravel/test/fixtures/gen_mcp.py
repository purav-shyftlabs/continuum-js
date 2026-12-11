"""Generate the golden MCP listing and tool results from the real Python FastMCP close server.

Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/decision-trace-timetravel/test/fixtures/gen_mcp.py
"""

import asyncio
import importlib.util
import json
import random
import sys
from pathlib import Path

from mcp.shared.memory import create_connected_server_and_client_session

APP = Path("reference/continuum-python/playground/decision-trace-timetravel")
OUT = Path(__file__).parent / "mcp-server.json"

# The amounts the verdict pivots on (D1 = $2M, the seeded $5M, the $1M floor) plus seeded random
# thresholds, so the golden covers both sides of every discrepancy amount.
rng = random.Random(8896)
THRESHOLDS = [0, 1, 40_000, 1_000_000, 1_999_999, 2_000_000, 2_000_001, 5_000_000, 10**9]
THRESHOLDS += [rng.randint(0, 6_000_000) for _ in range(12)]


def dump(model) -> dict:
    return model.model_dump(mode="json", by_alias=True, exclude_none=True)


async def main() -> None:
    spec = importlib.util.spec_from_file_location("timetravel_server", APP / "server.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    async with create_connected_server_and_client_session(mod.mcp._mcp_server) as client:
        tools = await client.list_tools()
        calls = [("get_close_data", {}), ("get_materiality_policy", {}), ("get_intercompany", {})]
        for t in THRESHOLDS:
            calls += [("assess_materiality", {"threshold_usd": t})]
            calls += [("compute_consolidation", {"threshold_usd": t})]
        out = {"server_name": mod.mcp.name, "tools": [dump(t) for t in tools.tools], "calls": []}
        for tool, args in calls:
            res = await client.call_tool(tool, args)
            out["calls"].append({"tool": tool, "args": args, "result": dump(res)})
    OUT.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {OUT}", file=sys.stderr)


asyncio.run(main())
