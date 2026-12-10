"""Generate conformance/fixtures/observability-metrics/*.json from continuum.observability.metrics (06-WP6).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_observability_metrics.py

Every case replays a generated op list on a fresh MetricsCollector:
  ["latency", name, ms] | ["open_latency", name] | ["tokens", name, {prompt_tokens, ...}]
  | ["error", name, ExceptionType, message] | ["metric", name, value] | ["increment", name, value?]

summary          ops -> get_summary()
prometheus       ops -> PrometheusExporter._format_prometheus_metrics(summary) (exact text)
statsd           ops + prefix -> the UDP datagram StatsD_Exporter sends (exact text)
json-file        ops + existing file text + append/pretty + clock -> the file JSONFileExporter writes
report-to-trace  ops + include flags + clock -> the trace.update/score/event calls, in order
"""

from __future__ import annotations

import asyncio
import builtins
import datetime as dt
import json
import os
import tempfile
from unittest import mock

from _common import FIXTURES, case, error, run
from generate_pycompat import nonintegral_float, rand_key, rand_str, rand_value

from continuum.observability import metrics as M

OUT = FIXTURES
N = 150
AREA = "observability-metrics"
EPOCH = dt.datetime(1970, 1, 1, tzinfo=dt.UTC)

MODELS = ["gpt-4o", "gpt-4o-mini", "openai/gpt-4o-mini", "GPT-4O-Turbo", "gpt-3.5-turbo-0125",
          "google/gemini-2.5-flash-lite", "gemini-2.5-pro", "anthropic/claude-sonnet-4.5",
          "claude-haiku-4.5", "claude-opus-4.5", "a/b/claude-opus-4.5", "unknown-model", "", None]
PRICED = [m for m in MODELS if m and m != "unknown-model"]
ERRORS = ["ValueError", "TypeError", "KeyError", "RuntimeError", "TimeoutError", "ConnectionError"]
NAMES = ["op", "llm-call", "db.query", "tool_x", "agent.run-1"]


def rand_name(r):
    return r.choice(NAMES) if r.random() < 0.7 else rand_key(r)


def positive(r):
    while True:
        x = r.uniform(0, 5000) if r.random() < 0.7 else r.random() * 10 ** r.randint(-4, 6)
        if not x.is_integer():
            return x


def rand_op(r, file_safe):
    roll = r.random()
    name = rand_name(r)
    if roll < 0.3:
        return ["latency", name, positive(r)]
    if roll < 0.35:
        return ["open_latency", name]
    if roll < 0.6:
        kw = {"prompt_tokens": r.randint(0, 5000), "completion_tokens": r.randint(0, 3000)}
        if r.random() < 0.3:
            kw["total_tokens"] = r.randint(0, 9000)
        if file_safe:  # every model priced and tokens > 0, so no cost is the integral float 0.0
            kw["prompt_tokens"] += 1
            if r.random() < 0.9:
                kw["model"] = r.choice(PRICED)
        elif r.random() < 0.9:
            kw["model"] = r.choice(MODELS)
        return ["tokens", name, kw]
    if roll < 0.75:
        return ["error", name, r.choice(ERRORS), rand_str(r, 8)]
    if roll < 0.9 or file_safe:
        value = nonintegral_float(r) if file_safe or r.random() < 0.7 else float(r.randint(-5, 5))
        return ["metric", name, value]
    return ["increment", name] + ([float(r.randint(0, 4)) + r.choice([0.0, 0.5])] if r.random() < 0.5 else [])


def rand_ops(r, file_safe=False):
    return [rand_op(r, file_safe) for _ in range(r.randint(0, 12))]


def collector(ops):
    mc = M.MetricsCollector()
    for op in ops:
        kind, name = op[0], op[1]
        if kind == "latency":
            mc.record_latency(name, op[2])
        elif kind == "open_latency":
            mc._latencies.append(M.LatencyMetric(name=name, start_time=0))
        elif kind == "tokens":
            mc.track_tokens(name, **op[2])
        elif kind == "error":
            mc.track_error(name, getattr(builtins, op[2])(op[3]))
        elif kind == "metric":
            mc.record_metric(name, op[2])
        else:
            mc.increment(name, *op[2:])
    return mc


def frozen(now_ms):
    now = EPOCH + dt.timedelta(milliseconds=now_ms)

    class Frozen(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    return mock.patch.object(M, "datetime", Frozen)


def has_integral_float(v):
    if isinstance(v, float):
        return v.is_integer()
    if isinstance(v, dict):
        return any(has_integral_float(x) for x in v.values())
    if isinstance(v, list):
        return any(has_integral_float(x) for x in v)
    return False


def rand_now(r):
    ms = r.randint(0, 4 * 10**12)
    return ms - ms % 1000 if r.random() < 0.2 else ms  # whole seconds: isoformat omits the fraction


# --- adapters (mirrored in conformance/runners/python/test_conformance.py) ------------------------


def prometheus(i):
    return M.PrometheusExporter("http://localhost:9091")._format_prometheus_metrics(
        collector(i["ops"]).get_summary())


def statsd(i):
    # The loop must exist before socket.socket is patched, or its self-pipe gets a MagicMock (fileno 1).
    loop = asyncio.new_event_loop()
    try:
        with mock.patch("socket.socket") as sock:
            ok = loop.run_until_complete(M.StatsD_Exporter(prefix=i["prefix"]).export(collector(i["ops"]).get_summary()))
    finally:
        loop.close()
    assert ok
    return sock.return_value.sendto.call_args.args[0].decode()


def json_file(i):
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "sub", "metrics.json")
        if i["existing"] is not None:
            os.makedirs(os.path.dirname(path))
            with open(path, "w") as f:
                f.write(i["existing"])
        with frozen(i["now_ms"]):
            exp = M.JSONFileExporter(path, append=i["append"], pretty=i["pretty"])
            assert asyncio.run(exp.export(collector(i["ops"]).get_summary()))
        with open(path) as f:
            return f.read()


class RecordingTrace:
    def __init__(self):
        self.calls = []

    def __getattr__(self, method):
        return lambda **kw: self.calls.append([method, kw])


def report_to_trace(i):
    trace = RecordingTrace()
    with frozen(i["now_ms"]):
        try:  # only latencies without a duration: Python raises KeyError('mean_ms')
            collector(i["ops"]).report_to_trace(trace, **i["flags"])
        except KeyError as e:
            return error(e)
    return trace.calls


# --- generators -----------------------------------------------------------------------------------


def gen_summary(r):
    return [case(AREA, "summary", n, "evaluate", "json-ordered", i, collector(i["ops"]).get_summary())
            for n, i in enumerate({"ops": rand_ops(r)} for _ in range(N))]


def gen_prometheus(r):
    return [case(AREA, "prometheus", n, "encode", "bytes", i, prometheus(i))
            for n, i in enumerate({"ops": rand_ops(r)} for _ in range(N))]


def gen_statsd(r):
    out = []
    for n in range(N):
        i = {"ops": rand_ops(r), "prefix": r.choice(["orchestrator", "app.metrics", rand_key(r)])}
        out.append(case(AREA, "statsd", n, "encode", "bytes", i, statsd(i)))
    return out


def file_safe_summary(r):
    while True:  # JS cannot tell 1.0 from 1: shared files carry no integral float
        ops = rand_ops(r, file_safe=True)
        if not has_integral_float(collector(ops).get_summary()):
            return ops


def rand_existing(r):
    roll = r.random()
    if roll < 0.2:
        return None
    if roll < 0.55:  # a file Python wrote earlier: a list of records, or one bare record
        prev = {"timestamp": (EPOCH + dt.timedelta(milliseconds=rand_now(r))).isoformat(),
                "metrics": collector(file_safe_summary(r)).get_summary()}
        data = [prev] * r.randint(1, 2) if r.random() < 0.7 else prev
        return json.dumps(data, indent=2 if r.random() < 0.7 else None, default=str)
    if roll < 0.85:
        while True:
            v = rand_value(r)
            if not has_integral_float(v):
                return json.dumps(v, indent=r.choice([None, 2]))
    return r.choice(["", "{not json", "[1, 2", "nul"])


def gen_json_file(r):
    out = []
    for n in range(N):
        i = {"ops": file_safe_summary(r), "existing": rand_existing(r), "append": r.random() < 0.7,
             "pretty": r.random() < 0.7, "now_ms": rand_now(r)}
        out.append(case(AREA, "json-file", n, "roundtrip", "bytes", i, json_file(i)))
    return out


def gen_report_to_trace(r):
    out = []
    for n in range(N // 2):  # each case carries the whole summary twice; keep the file small
        flags = {k: r.random() < 0.8 for k in
                 ["include_latency", "include_tokens", "include_errors", "include_custom"]}
        i = {"ops": rand_ops(r), "flags": flags, "now_ms": rand_now(r)}
        out.append(case(AREA, "report-to-trace", n, "evaluate", "json", i, report_to_trace(i)))
    return out


def main() -> None:
    run({"summary": gen_summary, "prometheus": gen_prometheus, "statsd": gen_statsd,
         "json-file": gen_json_file, "report-to-trace": gen_report_to_trace}, OUT, AREA)


if __name__ == "__main__":
    main()
