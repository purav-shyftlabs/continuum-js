"""Write every conformance fixture area to a target directory (default: conformance/fixtures).

    PYTHONDONTWRITEBYTECODE=1 python3.13 conformance/generators/python/run_all.py [TARGET_DIR]

The SDK-backed generators import the Python SDK from reference/continuum-python/src (or from an
installed `continuum` when CONTINUUM_PY_SRC is set to an empty string). Nothing is written there.
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def main() -> None:
    sys.dont_write_bytecode = True  # never leave __pycache__ in reference/ or the generators dir
    target = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / "conformance" / "fixtures"
    src = os.environ.get("CONTINUUM_PY_SRC", str(ROOT / "reference" / "continuum-python" / "src"))
    sys.path[:0] = [str(HERE)] + ([src] if src else [])
    # Settings read a .env from the working directory; generate from an empty one.
    os.chdir(tempfile.mkdtemp(prefix="conformance-gen-"))

    import generate_agent
    import generate_agent_execution
    import generate_cli
    import generate_connectors
    import generate_context_window
    import generate_eval_scripts
    import generate_evaluation
    import generate_handoff
    import generate_headroom
    import generate_llm
    import generate_llm_anthropic
    import generate_llm_openai
    import generate_memory
    import generate_memory_intelligence
    import generate_observability
    import generate_observability_metrics
    import generate_pycompat
    import generate_scripts
    import generate_run_state
    import generate_security
    import generate_session
    import generate_settings
    import generate_temporal
    import generate_tool_attention
    import generate_tools
    import generate_trace
    import generate_untrusted_content
    import generate_workflow
    import generate_workflow_concurrent
    import generate_workflow_iterative

    generate_pycompat.OUT = target / "pycompat"
    generate_pycompat.main()
    for module in (generate_session, generate_trace, generate_cli, generate_settings, generate_memory,
                   generate_memory_intelligence,
                   generate_security, generate_llm, generate_observability, generate_tools,
                   generate_temporal, generate_headroom, generate_connectors,
                   generate_llm_openai, generate_observability_metrics, generate_untrusted_content,
                   generate_context_window, generate_llm_anthropic, generate_agent, generate_run_state,
                   generate_tool_attention, generate_handoff, generate_agent_execution, generate_evaluation,
                   generate_workflow, generate_workflow_iterative, generate_workflow_concurrent,
                   generate_eval_scripts, generate_scripts):
        module.OUT = target
        module.main()


if __name__ == "__main__":
    main()
