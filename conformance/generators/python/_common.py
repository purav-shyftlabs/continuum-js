"""Shared helpers for the SDK-backed generators (session, trace, cli).

They import the real SDK from reference/continuum-python/src, so run them with
PYTHONDONTWRITEBYTECODE=1 and PYTHONPATH=reference/continuum-python/src (run_all.py sets both up).
"""

from __future__ import annotations

import json
import random
from pathlib import Path

from generate_pycompat import GENERATED_BY, SEED

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"
ISO_OFFSETS = [0, 0, 60, -300, 330, 345, -480, 600, 840, -720, 30]


def case(area: str, name: str, i: int, kind: str, compare: str, input_, expected, notes=None):
    c = {
        "id": f"{area}.{name}.{i:04d}",
        "area": area,
        "kind": kind,
        "compare": compare,
        "input": input_,
        "expected": expected,
        "generated_by": GENERATED_BY,
    }
    if notes:
        c["notes"] = notes
    return c


def error(e: BaseException) -> dict:
    return {"error": type(e).__name__, "message": str(e)}


def rng(area: str, name: str) -> random.Random:
    return random.Random(f"{SEED}:{area}:{name}")


def rand_iso(r: random.Random) -> str:
    """An ISO 8601 string as Python's datetime.fromisoformat accepts it (offsets, Z, naive)."""
    import datetime as dt

    us = r.randint(0, 2**62) % (8 * 10**15)  # 1970..2223
    if r.random() < 0.25:
        us -= us % 10**6  # microsecond == 0: isoformat omits the fraction
    t = dt.datetime(1970, 1, 1) + dt.timedelta(microseconds=us)
    roll = r.random()
    if roll < 0.1:
        return t.isoformat()  # naive
    minutes = r.choice(ISO_OFFSETS)
    s = t.replace(tzinfo=dt.timezone(dt.timedelta(minutes=minutes))).isoformat()
    return s[:-6] + "Z" if minutes == 0 and roll < 0.3 else s


def write(out: Path, area: str, files: dict[str, list[dict]]) -> None:
    d = out / area
    d.mkdir(parents=True, exist_ok=True)
    for name, cases in files.items():
        path = d / f"{name}.json"
        path.write_text(json.dumps(cases, indent=2, ensure_ascii=True, allow_nan=False) + "\n")
        print(f"{area}/{name}.json: {len(cases)} cases")


def run(generators: dict, out: Path, area: str) -> None:
    write(out, area, {name: gen(rng(area, name)) for name, gen in generators.items()})
