"""Generate conformance/fixtures/observability/*.json from the real continuum.observability (spec 06).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_observability.py

redact-for-telemetry  redact_for_telemetry over generated payloads, policy stores, subjects, labels
                      and mask_secrets, with the policy passed explicitly or published ambiently ->
                      the result and the exact (subjects, resource) handed to store.check
config                ObservabilityConfig over generated field sets and settings defaults ->
                      is_configured, get_provider_config, to_langfuse_kwargs, to_dict, or the
                      ValidationError for out-of-range / mistyped input
usage                 the Langfuse v2 SDK's usage conversion (what LangfuseClient.generation sends)
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest import mock

from _common import FIXTURES, case, error, run
from generate_pycompat import nonintegral_float, rand_key, rand_str
from generate_security import policy
from langfuse.utils import _convert_usage_input

from continuum.observability.config import ObservabilityConfig
from continuum.observability.data_redaction import redact_for_telemetry
from continuum.security.policy import AccessPolicy, PolicyStore
from continuum.security.policy_context import use_active_policy

OUT = FIXTURES
N = 300

KEYS = ["query", "api_key", "API-Key", "token", "prompt_tokens", "completion_tokens", "password",
        "auth_method", "usage", "secret", "access_key", "private-key", "session_secret", "bearer",
        "credential", "name", "items", "authorization"]
SECRET_VALUES = ["sk-" + "a1B2c3D4e5" * 3, "pk-lf-abc123", "sk-lf-XYZ789", "Bearer tok.en-1_x",
                 "sk-short", "x", ""]
LABELS = ["pii", "phi", "billing_x", "a", "B", "data:pii", "é", "\U0001f600", "Ａ", "zz"]


def rand_payload(r, depth=0):
    roll = r.random()
    if depth >= 7 or roll < 0.35:
        roll = r.random()
        if roll < 0.35:
            s = r.choice(SECRET_VALUES)
            return rand_str(r, 4) + s + rand_str(r, 4) if r.random() < 0.5 else s
        if roll < 0.55:
            return rand_str(r)
        if roll < 0.75:
            return r.randint(-1000, 1000)
        if roll < 0.85:
            return nonintegral_float(r)
        return r.choice([None, True, False])
    if roll < 0.55:
        return [rand_payload(r, depth + 1) for _ in range(r.randint(0, 3))]
    return {(r.choice(KEYS) if r.random() < 0.7 else rand_key(r)): rand_payload(r, depth + 1)
            for _ in range(r.randint(0, 4))}


def gen_redact(r):
    out = []
    for n in range(N):
        data = rand_payload(r) if r.random() < 0.3 else {
            r.choice(KEYS): rand_payload(r, 1) for _ in range(r.randint(0, 5))}
        has_store = r.random() < 0.7
        policies = [policy(r) for _ in range(r.randint(0, 3))] if has_store else []
        if has_store and r.random() < 0.6:  # a rule that targets one of the labels for telemetry
            policies.append({"name": r.choice(["no_pii_telemetry", "p", ""]),
                             "subjects": [r.choice(LABELS + ["agent*", "*"])],
                             "resources": [r.choice(["telemetry", "tele*", "*", "tool:*"])],
                             "effect": r.choice(["deny", "deny", "allow"]), "denial_message": ""})
        i = {
            "data": data,
            "policies": policies if has_store else None,
            "default_effect": r.choice(["allow", "deny"]),
            "subject": r.choice([None, "agent", "agent_x", rand_str(r, 5)]),
            "labels": None if r.random() < 0.3 else r.sample(LABELS, r.randint(0, 4)),
            "mask_secrets": r.choice([None, True, False]),
            "ambient": r.random() < 0.3 if has_store else False,
            "ambient_labels": r.sample(LABELS, r.randint(0, 3)),
        }
        out.append(case("observability", "redact-for-telemetry", n, "evaluate", "json-ordered", i,
                        redact(i)))
    return out


def redact(i):
    store = None
    if i["policies"] is not None:
        store = PolicyStore(default_effect=i["default_effect"])
        for p in i["policies"]:
            store.add_policy(AccessPolicy(**p))
    checked = []
    if store is not None:
        real = store.check
        store.check = lambda s, res: checked.append([s, res]) or real(s, res)
    labels = None if i["labels"] is None else set(i["labels"])
    kwargs = {} if i["mask_secrets"] is None else {"mask_secrets": i["mask_secrets"]}
    try:
        if i["ambient"]:
            ctx = SimpleNamespace(data_labels=set(i["ambient_labels"]))
            with use_active_policy(store, i["subject"] or "agent", ctx):
                result = redact_for_telemetry(i["data"], labels=labels, **kwargs)
        else:
            result = redact_for_telemetry(i["data"], policy_store=store, subject=i["subject"],
                                          labels=labels, **kwargs)
    except Exception as e:  # noqa: BLE001
        return error(e)
    return {"result": result, "checked": checked}


SETTINGS = {"langfuse_enabled": [True, False], "langfuse_public_key": [None, "", "pk-lf-1"],
            "langfuse_secret_key": [None, "", "sk-lf-1"],
            "langfuse_host": ["http://localhost:3000", "https://cloud.langfuse.com"],
            "langfuse_sample_rate": [1.0, 0.25], "langfuse_flush_interval": [1, 5],
            "langfuse_flush_at": [15, 1], "langfuse_debug": [False, True],
            "langfuse_release": [None, "", "v1"], "environment": ["development", "prod"]}
FIELDS = {"providers": lambda r: r.sample(["langfuse", "vertex", "x"], r.randint(0, 2)),
          "provider_configs": lambda r: {k: {"k": rand_str(r, 3)} for k in
                                         r.sample(["langfuse", "vertex"], r.randint(0, 2))},
          "enabled": lambda r: r.choice([True, False]),
          "public_key": lambda r: r.choice([None, "", "pk-lf-2"]),
          "secret_key": lambda r: r.choice([None, "", "sk-lf-2"]),
          "host": lambda r: r.choice(["http://h:1", "https://x.example"]),
          "sample_rate": lambda r: r.choice([0, 0.5, 1, 0.125, -0.1, 1.5]),
          "flush_interval": lambda r: r.choice([0, 2, 30]),
          "flush_at": lambda r: r.choice([1, 100]),
          "debug": lambda r: r.choice([True, False]),
          "release": lambda r: r.choice([None, "", "r2"]),
          "environment": lambda r: r.choice(["staging", ""]),
          "default_tags": lambda r: [rand_str(r, 4) for _ in range(r.randint(0, 2))],
          "default_metadata": lambda r: {rand_key(r): r.choice([None, 1, "v"])
                                         for _ in range(r.randint(0, 2))},
          "bogus_extra": lambda r: 1}
WRONG_TYPES = {"enabled": None, "host": None, "public_key": 5, "flush_interval": 1.5,
               "providers": "langfuse", "default_tags": [1]}


def gen_config(r):
    out = []
    for n in range(N):
        s = {k: r.choice(v) for k, v in SETTINGS.items()}
        fields = {k: f(r) for k, f in FIELDS.items() if r.random() < 0.4}
        if r.random() < 0.05:
            k = r.choice(list(WRONG_TYPES))
            fields[k] = WRONG_TYPES[k]
        i = {"settings": s, "fields": fields}
        out.append(case("observability", "config", n, "evaluate", "json-ordered", i, config(i)))
    return out


def config(i):
    from continuum.config import settings

    with mock.patch.multiple(settings, **i["settings"]):
        try:
            c = ObservabilityConfig(**i["fields"])
        except Exception as e:  # noqa: BLE001
            return {"error": type(e).__name__}
    return {
        "is_configured": c.is_configured(),
        "provider_config": {p: c.get_provider_config(p) for p in ["langfuse", "vertex", "x"]},
        "langfuse_kwargs": c.to_langfuse_kwargs(),
        "to_dict": c.to_dict(),
    }


USAGE_KEYS = ["promptTokens", "prompt_tokens", "completionTokens", "completion_tokens",
              "totalTokens", "total_tokens", "inputCost", "input_cost", "outputCost",
              "output_cost", "totalCost", "total_cost", "input", "output", "total", "unit", "other"]


def gen_usage(r):
    out = []
    for n in range(N):
        keys = r.sample(USAGE_KEYS[:12] if r.random() < 0.7 else USAGE_KEYS, r.randint(0, 4))
        i = {k: r.choice([r.randint(0, 5000), nonintegral_float(r), None, "12", "x"])
             for k in keys}
        try:
            exp = {k: v for k, v in _convert_usage_input(dict(i)).items() if v is not None}
        except Exception as e:  # noqa: BLE001
            exp = error(e)
        out.append(case("observability", "usage", n, "evaluate", "json", i, exp))
    return out


def main() -> None:
    run({"redact-for-telemetry": gen_redact, "config": gen_config, "usage": gen_usage}, OUT,
        "observability")


if __name__ == "__main__":
    main()
