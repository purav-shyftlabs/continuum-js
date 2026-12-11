"""Generate the golden topology listing (agent names, instructions, tool names, workflow wiring)
from the real Python agents.py BUILDERS. Run from the repo root:
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
    .cache/py/bin/python playground/decision-trace-timetravel/test/fixtures/gen_agents.py
"""

import importlib.util
import json
import sys
from pathlib import Path

APP = Path("reference/continuum-python/playground/decision-trace-timetravel")
OUT = Path(__file__).parent / "agents.json"
TOOLS = ["get_close_data", "get_materiality_policy", "get_intercompany", "assess_materiality",
         "compute_consolidation"]


def describe(a):
    out = {
        "name": a.name,
        "type": type(a).__name__,
        "model": a.model,
        "instructions": a.instructions,
        "tools": [t["function"]["name"] for t in a.tools or []],
        "handoffs": [[h.target_agent, h.description, h.return_to_parent] for h in a.handoffs],
    }
    for attr in ("sequential_config", "parallel_config", "router_config", "scatter_config",
                 "supervised_config", "reflection_config", "termination", "planner_config"):
        cfg = getattr(a, attr, None)
        if cfg is not None and hasattr(cfg, "to_dict"):
            out[attr] = cfg.to_dict()
    for attr in ("agents", "agent", "pro_agent", "con_agent", "judge_agent"):
        sub = getattr(a, attr, None)
        if isinstance(sub, list):
            out[attr] = [s.name for s in sub]
        elif sub is not None and hasattr(sub, "name"):
            out[attr] = sub.name
    if getattr(a, "routes", None):
        out["routes"] = [r.to_dict() for r in a.routes]
        out["fallback_agent_name"] = a.fallback_agent_name
    return out


def main():
    spec = importlib.util.spec_from_file_location("timetravel_agents", APP / "agents.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    tools = [{"type": "function", "function": {"name": f"trace__{n}", "parameters": {}}}
             for n in TOOLS]
    data = {}
    for mode, builder in mod.BUILDERS.items():
        entry, agents = builder(tools, None, "openai/gpt-4o")
        data[mode] = {"entry": describe(entry), "agents": [describe(a) for a in agents]}
    OUT.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {OUT}", file=sys.stderr)


main()
