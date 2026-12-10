#!/usr/bin/env python3
"""Collect every pytest node id of the pinned Python checkout into conformance/parity/python-nodes.json.

Runs `pytest --collect-only -q -p no:cacheprovider` over `tests` and each `playground/*/test_*.py`
without writing into the checkout: no bytecode, no pytest cache, and the virtualenv lives in
.cache/py. The package is not installed; its `src/` goes on PYTHONPATH, so the checkout is only read.

Usage: python3 scripts/parity/collect-py.py [--checkout reference/continuum-python]
Needs `uv` on PATH (it creates the Python 3.13 virtualenv).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VENV = ROOT / ".cache" / "py"
OUT = ROOT / "conformance" / "parity" / "python-nodes.json"
# Optional-dependency groups needed to import the test modules (temporal: tests/unit/temporal and the
# test_issue04 file). Playground apps need a web stack the core dependencies do not pull in.
EXTRAS = ("dev", "temporal")
PLAYGROUND_DEPS = ("fastapi", "uvicorn", "jinja2", "python-multipart")


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, text=True, capture_output=True, **kw)


def ensure_venv(checkout: Path) -> Path:
    python = VENV / "bin" / "python"
    env = {**os.environ, "UV_CACHE_DIR": str(ROOT / ".cache" / "uv")}
    if not python.exists():
        subprocess.run(["uv", "venv", "--python", "3.13", str(VENV)], check=True, env=env)
    project = tomllib.loads((checkout / "pyproject.toml").read_text())["project"]
    deps = list(project["dependencies"])
    for extra in EXTRAS:
        deps += project["optional-dependencies"][extra]
    deps += PLAYGROUND_DEPS
    subprocess.run(
        ["uv", "pip", "install", "--quiet", "--python", str(python), *deps], check=True, env=env
    )
    return python


def collect(python: Path, checkout: Path, targets: list[str]) -> tuple[list[str], str]:
    env = {
        **os.environ,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(checkout / "src"),
    }
    proc = run(
        [str(python), "-m", "pytest", "--collect-only", "-q", "-p", "no:cacheprovider",
         "--rootdir", str(checkout), *targets],
        cwd=checkout,
        env=env,
    )
    nodes = [line for line in proc.stdout.splitlines() if "::" in line and not line.startswith(" ")]
    errors = proc.stdout if proc.returncode not in (0, 5) else ""
    return nodes, errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkout", default=str(ROOT / "reference" / "continuum-python"))
    parser.add_argument("--skip-install", action="store_true")
    args = parser.parse_args()
    checkout = Path(args.checkout).resolve()
    python = VENV / "bin" / "python" if args.skip_install else ensure_venv(checkout)

    nodes, errors = collect(python, checkout, ["tests"])
    failed = bool(errors)
    if errors:
        print(errors, file=sys.stderr)
    # One run per playground file: the apps share module names (server, config, agent).
    for test_file in sorted(checkout.glob("playground/*/test_*.py")):
        rel = str(test_file.relative_to(checkout))
        found, errors = collect(python, checkout, [rel])
        nodes += found
        if errors:
            failed = True
            print(errors, file=sys.stderr)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(sorted(set(nodes)), indent=2) + "\n")
    tests = sum(n.startswith("tests/") for n in nodes)
    print(f"{len(nodes)} nodes ({tests} tests/, {len(nodes) - tests} playground/) -> {OUT}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
