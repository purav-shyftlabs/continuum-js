"""Generate conformance/fixtures/scripts/*.json by running the real Python scripts/ (spec 08 section 8.1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        .cache/py/bin/python conformance/generators/python/generate_scripts.py

health_check.py and bench_memory_write_mode.py run as subprocesses in a clean environment (only the
case's variables); their volatile parts (timings, clocks, driver error text) become regex wildcards.
check_structured_output.py runs in-process with AgentRunner replaced by a scripted stub, so its
whole report is compared byte for byte.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

from _common import FIXTURES, case, run
from generate_cli import regex_escape

ROOT = Path(__file__).resolve().parents[3]
PY_SCRIPTS = ROOT / "reference" / "continuum-python" / "scripts"
SRC = ROOT / "reference" / "continuum-python" / "src"

NUM = r"-?[0-9]+(\.[0-9]+)?(e[-+]?[0-9]+)?"
LINE = r"[^\n]*"
OUT = FIXTURES


def run_script(name: str, argv: list[str], env: dict[str, str]) -> tuple[str, int]:
    """Run a Python script with only `env` (plus what Python needs) and return (stdout, exit code)."""
    base = {"PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(SRC),
            "PYTHONIOENCODING": "utf-8", "LOG_LEVEL": "CRITICAL"}
    with tempfile.TemporaryDirectory() as cwd:  # settings read a .env from the working directory
        p = subprocess.run([sys.executable, str(PY_SCRIPTS / name), *argv], env={**base, **env}, cwd=cwd,
                           capture_output=True, text=True, encoding="utf-8", timeout=120)
    return p.stdout, p.returncode


def scrub_logs(out: str) -> str:
    """Drop SDK log lines (they go to stdout in Python; TS logs to stderr)."""
    return "".join(l for l in out.splitlines(keepends=True) if not re.match(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ", l))


# --- health_check.py --------------------------------------------------------------------------------

LLM_KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "AZURE_API_KEY"]
MODELS = ["gpt-4o-mini", "claude-haiku-4-5-20251001", "gemini/gemini-2.5-flash", "azure/gpt-4o"]
SERVICES = ["redis", "vector_store", "qdrant", "milvus", "langfuse", "llm"]


def health_input(r) -> dict:
    # Redis is the one live probe: closed port, so it is unhealthy with driver-specific text.
    redis = r.random() < 0.3
    env = {"SESSION_ENABLED": "true" if redis else "false", "MEMORY_ENABLED": "false",
           "TEMPORAL_ENABLED": "false", "VECTOR_STORE_PROVIDER": r.choice(["qdrant", "milvus"]),
           "LANGFUSE_ENABLED": r.choice(["true", "false"]), "DEFAULT_LLM_MODEL": r.choice(MODELS)}
    if redis:
        env |= {"SESSION_REDIS_HOST": "127.0.0.1", "SESSION_REDIS_PORT": "1"}
    for k in LLM_KEYS:
        if r.random() < 0.3:
            env[k] = "test-%08x" % r.getrandbits(32)
    argv: list[str] = []
    if r.random() < 0.5:
        # A single redis probe can time out in one SDK and fail fast in the other: keep it out.
        argv += ["-s", r.choice([s for s in SERVICES if not (redis and s == "redis")] + ["bogus"])]
    for flag in ("-j", "-v", "-q"):
        if r.random() < 0.4:
            argv.append(flag)
    if r.random() < 0.3:
        argv += ["-t", r.choice(["1", "2.5", "1e1"])]
    return {"argv": argv, "env": env}


def json_pattern(v, depth: int, volatile: bool) -> str:
    """json.dumps(v, indent=2) as a regex; timings, clocks and live-probe text are wildcards."""
    pad, inner = "\n" + "  " * depth, "\n" + "  " * (depth + 1)
    if isinstance(v, dict):
        if not v:
            return r"\{\}"
        items = []
        for k, x in v.items():
            key = regex_escape(json.dumps(k)) + ": "
            if k in ("latency_ms", "total_latency_ms"):
                items.append(key + NUM)
            elif k == "checked_at":
                items.append(key + r'"[^"]*"')
            elif volatile and k in ("message", "details"):
                items.append(key + (r'"[^\n]*"' if k == "message" else r"(\{\}|\{[\s\S]*?\n" + "  " * (depth + 1) + r"\})"))
            else:
                items.append(key + json_pattern(x, depth + 1, volatile or (k == "redis" and depth == 1)))
        return r"\{" + regex_escape(inner) + ("," + regex_escape(inner)).join(items) + regex_escape(pad) + r"\}"
    if isinstance(v, list):
        if not v:
            return r"\[\]"
        return r"\[" + regex_escape(inner) + ("," + regex_escape(inner)).join(json_pattern(x, depth + 1, volatile) for x in v) + regex_escape(pad) + r"\]"
    return regex_escape(json.dumps(v))


def text_pattern(out: str, redis_live: bool) -> str:
    """Table output as a regex: clock, latency figures and the live redis row are wildcards."""
    parts, in_redis = [], False
    for line in out.split("\n"):
        if in_redis:
            if line.startswith("     └─ "):
                continue  # live-probe details: matched by the optional group added below
            parts[-1] += r"(\n     └─ [^\n]*)*"
            in_redis = False
        if line.startswith("  Time:   "):
            parts.append(regex_escape("  Time:   ") + r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}")
            continue
        if line.startswith("  Latency: "):
            parts.append(regex_escape("  Latency: ") + NUM + "ms total")
            continue
        m = re.match(r"^(  \S+ (\S+) +│ \S+ +│) +[0-9.]+ms │ (.*)$", line)
        if m:
            in_redis = redis_live and m.group(2) == "REDIS"
            parts.append(regex_escape(m.group(1)) + r" +[0-9.]+ms │ " + (LINE if in_redis else regex_escape(m.group(3))))
            continue
        parts.append(regex_escape(line))
    return "\n".join(parts)


def health_check(i) -> str:
    stdout, code = run_script("health_check.py", i["argv"], i["env"])
    return stdout + f"<exit {code}>"


def gen_health_check(r):
    out = []
    for i in range(24):
        inp = health_input(r)
        stdout, code = run_script("health_check.py", inp["argv"], inp["env"])
        live = inp["env"]["SESSION_ENABLED"] == "true"
        if stdout.lstrip().startswith("{"):
            body = json.loads(stdout[: stdout.rindex("}") + 1])
            tail = stdout[stdout.rindex("}") + 1:]
            pattern = json_pattern(body, 0, False) + regex_escape(tail)
        else:
            pattern = text_pattern(stdout, live)
        pattern = "^" + pattern + regex_escape(f"<exit {code}>") + "$"
        assert re.fullmatch(pattern, stdout + f"<exit {code}>"), (inp, stdout)
        out.append(case("scripts", "health-check", i, "evaluate", "regex", inp, pattern,
                        "stdout, then <exit N>; SDK log lines are not part of it"))
    return out


# --- bench_memory_write_mode.py ---------------------------------------------------------------------

def bench_table(i) -> str:
    stdout, code = run_script("bench_memory_write_mode.py", ["--iterations", str(i["iterations"]),
                              "--mem-latency-ms", str(i["mem_latency_ms"])], {})
    return scrub_logs(stdout) + f"<exit {code}>"


def gen_bench_table(r):
    out = []
    for i in range(6):
        inp = {"iterations": r.randint(1, 6), "mem_latency_ms": r.choice([1, 2.5, 5, 10])}
        stdout = bench_table(inp)
        # Every timing is printed as %8.2f followed by "ms"; the configured latency is not (repr).
        parts = re.split(r"(?<=[= ]) *-?[0-9]+\.[0-9]{2}(?=ms)", stdout)
        pattern = "^" + (" *" + NUM).join(regex_escape(p) for p in parts) + "$"
        assert re.fullmatch(pattern, stdout), stdout
        out.append(case("scripts", "bench-table", i, "evaluate", "regex", inp, pattern,
                        "stdout without SDK log lines, then <exit N>; timings are wildcards"))
    return out


# --- check_structured_output.py ---------------------------------------------------------------------

def rand_text(r, n: int) -> str:
    alphabet = "abcdefghij klm'\"\\\né✓😀"
    return "".join(r.choice(alphabet) for _ in range(r.randint(0, n)))


def rand_review(r) -> dict:
    return {"sentiment": r.choice(["positive", "mixed", "négatif", "it's ok"]),
            "score": r.choice([r.randint(0, 10), round(r.uniform(0, 10), r.randint(0, 3)), 0.1 + 0.2]),
            "summary": rand_text(r, 60)}


def rand_error(r) -> dict:
    msg = r.choice(["Missing API key for provider", "Invalid x-api-KEY header", "connection reset",
                    "rate limited", "API unavailable", "bad key"]) + rand_text(r, 140)
    return {"raise": {"type": r.choice(["RuntimeError", "AgentExecutionError", "ValueError"]), "message": msg}}


def rand_stream_value(r):
    roll = r.random()
    if roll < 0.15:
        return None
    if roll < 0.25:
        return rand_text(r, 20)
    d = rand_review(r)
    if roll < 0.45:  # invalid: a field missing or of the wrong type
        k = r.choice(list(d))
        if r.random() < 0.5:
            del d[k]
        else:
            d[k] = [1] if k == "score" else r.choice([5, ["x"]])
    elif roll < 0.55:
        d["extra"] = "ignored"
    return d


def rand_scenario(r) -> dict:
    model = r.choice(["gpt-4o-mini", "claude-haiku-4-5-20251001", "gemini/gemini-2.5-flash", "m-%04x" % r.getrandbits(16)])
    runs = rand_error(r) if r.random() < 0.3 else {
        "content": r.choice([None, rand_text(r, 120)]),
        "structured": r.choice([None, rand_review(r), rand_review(r), rand_text(r, 10)])}
    stream = rand_error(r) if r.random() < 0.15 else {
        "deltas": [rand_text(r, 40) for _ in range(r.randint(0, 4))],
        "key": r.choice(["structured_output", "structured", "parsed"]),
        "structured": rand_stream_value(r)}
    return {"model": model, "run": runs, "stream": stream}


class StubRunner:
    """The AgentRunner surface the script uses, replaying one scripted scenario."""

    def __init__(self, scenario: dict, mod) -> None:
        self.s, self.mod = scenario, mod

    @staticmethod
    def _raise(spec: dict):
        raise type(spec["type"], (Exception,), {})(spec["message"])

    async def run(self, agent, input, context):
        spec = self.s["run"]
        if "raise" in spec:
            self._raise(spec["raise"])
        so = spec["structured"]
        return SimpleNamespace(content=spec["content"],
                               structured_output=self.mod.Review(**so) if isinstance(so, dict) else so)

    async def run_stream(self, agent, input):
        spec = self.s["stream"]
        if "raise" in spec:
            self._raise(spec["raise"])
        from continuum.agent.types import EventType

        for d in spec["deltas"]:
            yield SimpleNamespace(type=EventType.CONTENT_DELTA, data={"delta": d})
        yield SimpleNamespace(type=EventType.RUN_END, data={spec["key"]: spec["structured"]})


def structured_output(i) -> str:
    """stdout of main() with a stub runner per scripted model, then <exit N>."""
    if str(PY_SCRIPTS) not in sys.path:
        sys.path.insert(0, str(PY_SCRIPTS))
    import check_structured_output as mod  # loads no .env here: the reference checkout has none

    queue = list(i["scenarios"])
    mod.AgentRunner = lambda config: StubRunner(queue.pop(0), mod)
    buf, code = io.StringIO(), 0
    with contextlib.redirect_stdout(buf):
        old, sys.argv = sys.argv, ["check_structured_output.py", *i["argv"]]
        try:
            asyncio.run(mod.main())
        except SystemExit as e:
            code = e.code
        finally:
            sys.argv = old
    return buf.getvalue() + f"<exit {code}>"


def gen_structured_output(r):
    out = []
    for i in range(30):
        scenarios = [rand_scenario(r) for _ in range(r.randint(1, 3))]
        inp = {"argv": [s["model"] for s in scenarios], "scenarios": scenarios}
        out.append(case("scripts", "structured-output", i, "evaluate", "bytes", inp, structured_output(inp),
                        "stdout of main() with a stub runner per model, then <exit N>"))
    return out


# The Python conformance runner reuses these for the cases above.
ADAPTERS = {"health-check": health_check, "bench-table": bench_table, "structured-output": structured_output}

GENERATORS = {
    "health-check": gen_health_check,
    "bench-table": gen_bench_table,
    "structured-output": gen_structured_output,
}


def main() -> None:
    os.environ.pop("SMART_GATEWAY_URL", None)
    run(GENERATORS, OUT, "scripts")


if __name__ == "__main__":
    main()
