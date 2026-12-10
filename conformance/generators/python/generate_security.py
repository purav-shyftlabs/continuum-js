"""Generate conformance/fixtures/security/*.json from the real continuum.security (spec 03 section 3.3).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_security.py

policy-check   generated policy stores (init / add_policy / default_deny, replacements, removals,
               odd effects) checked against generated subjects and resources -> every decision
is-weak-secret is_weak_secret over generated credentials and min_length values
enforce        enforce_credential under a generated CONTINUUM_ALLOW_INSECURE value -> ok, the
               warning text, or the InsecureConfigurationError message and context
"""

from __future__ import annotations

import os
from unittest import mock

from _common import FIXTURES, case, run
from generate_pycompat import rand_name, rand_pattern, rand_str

from continuum.exceptions import InsecureConfigurationError
from continuum.security import secrets_guard
from continuum.security.policy import AccessPolicy, PolicyStore
from continuum.security.secrets_guard import ALLOW_INSECURE_ENV, enforce_credential, is_weak_secret

OUT = FIXTURES
N = 300

SUBJECT_PATTERNS = ["*", "agent*", "billing_*", "pii", "phi", "[a-c]*", "?", "*_agent", "data:*"]
RESOURCE_PATTERNS = ["tool:*", "tool:delete_*", "tool:weather__*", "tool:*get_*", "llm:gemini*",
                     "memory:*/private", "data:pii", "llm:gemini/gemini-2.5-flash", "*"]
EFFECTS = ["allow", "deny", "allow", "deny", "Deny", "block", ""]
DEFAULT_EFFECTS = ["allow", "deny", "deny", "Deny", "", "allow "]
NAMES = ["p0", "p1", "p2", "p3", "billing", "no_shell"]


def pattern(r, pool):
    return r.choice(pool) if r.random() < 0.5 else rand_pattern(r)


def target(r, patterns, pool):
    """A name that usually matches one of the store's patterns (or of the pool)."""
    roll = r.random()
    if roll < 0.6 and patterns:
        return rand_name(r, r.choice(patterns))
    if roll < 0.8:
        return rand_name(r, r.choice(pool))
    return rand_str(r, 10)


def policy(r):
    return {
        "name": r.choice(NAMES) if r.random() < 0.85 else rand_str(r, 6),
        "subjects": [pattern(r, SUBJECT_PATTERNS) for _ in range(r.choice([0, 1, 1, 2, 3]))],
        "resources": [pattern(r, RESOURCE_PATTERNS) for _ in range(r.choice([0, 1, 1, 2, 3]))],
        "effect": r.choice(EFFECTS),
        "denial_message": rand_str(r, 12) if r.random() < 0.5 else "",
    }


def build(i):
    policies = [AccessPolicy(**p) for p in i["policies"]]
    if i["via"] == "default_deny":
        store = PolicyStore.default_deny(policies)
    elif i["via"] == "init":
        store = PolicyStore(_policies=policies, default_effect=i["default_effect"])
    else:
        store = PolicyStore(default_effect=i["default_effect"])
        for p in policies:
            store.add_policy(p)
    for name in i["remove"]:
        store.remove_policy(name)
    return store


def decide(i):
    store = build(i)
    decisions = []
    for subject, resource in i["checks"]:
        d = store.check(subject, resource)
        decisions.append({"allowed": d.allowed, "policy_name": d.policy_name, "reason": d.reason,
                          "denial_message": d.denial_message})
    return {"policies": [p.name for p in store.list_policies()], "decisions": decisions}


def gen_policy_check(r):
    out = []
    for n in range(N):
        policies = [policy(r) for _ in range(r.randint(0, 5))]
        subjects = [s for p in policies for s in p["subjects"]]
        resources = [x for p in policies for x in p["resources"]]
        checks = []
        for _ in range(r.randint(1, 6)):
            subject = target(r, subjects, SUBJECT_PATTERNS)
            if r.random() < 0.4:
                subject = [target(r, subjects, SUBJECT_PATTERNS) for _ in range(r.randint(0, 3))]
            checks.append([subject, target(r, resources, RESOURCE_PATTERNS)])
        i = {
            "via": r.choice(["init", "add", "default_deny"]),
            "default_effect": r.choice(DEFAULT_EFFECTS),
            "policies": policies,
            "remove": [r.choice(NAMES) for _ in range(r.randint(0, 1))],
            "checks": checks,
        }
        out.append(case("security", "policy-check", n, "evaluate", "json-ordered", i, decide(i)))
    return out


WEAK = ["sdk123456789", "myredissecret", "changeme", "CHANGEME_generate_with_openssl_rand_hex_32"]
PADDING = ["", " ", "\t", "\n", "　", "\u0085", "﻿", "\xa0", "\x1c"]


def rand_case(r, s):
    return "".join(c.upper() if r.random() < 0.5 else c for c in s)


def credential(r):
    roll = r.random()
    if roll < 0.05:
        return None
    pad = lambda: r.choice(PADDING)  # noqa: E731
    if roll < 0.15:
        return "".join(r.choice(PADDING) for _ in range(r.randint(0, 3)))
    if roll < 0.35:
        return pad() + rand_case(r, r.choice(WEAK)) + pad()
    if roll < 0.45:
        return rand_str(r, 6) + rand_case(r, "changeme") + rand_str(r, 6)
    if roll < 0.55:
        return pad() + "#" + rand_str(r, 40)
    if roll < 0.75:  # around the 32-character floor
        return pad() + "".join(r.choice("abcdef0123456789") for _ in range(r.randint(28, 36))) + pad()
    return rand_str(r, 40)


def gen_is_weak(r):
    out = []
    for n in range(N):
        i = {"value": credential(r), "min_length": r.choice([0, 0, 32, 1, 5, 40])}
        exp = is_weak_secret(i["value"], min_length=i["min_length"])
        out.append(case("security", "is-weak-secret", n, "evaluate", "json", i, exp))
    return out


ALLOW = [None, "1", "true", "TRUE", " yes ", "On", "0", "false", "", "y", "\xa0on", "1\t", "no"]


def enforce(i):
    env = {k: v for k, v in os.environ.items() if k != ALLOW_INSECURE_ENV}
    if i["allow"] is not None:
        env[ALLOW_INSECURE_ENV] = i["allow"]
    warnings = []
    with (
        mock.patch.dict(os.environ, env, clear=True),
        mock.patch.object(secrets_guard.logger, "warning", lambda m, *a, **k: warnings.append(m % a)),
    ):
        try:
            enforce_credential(service=i["service"], credential=i["credential"], env_var=i["env_var"],
                               min_length=i["min_length"])
        except InsecureConfigurationError as e:
            return {"outcome": "raise", "error": type(e).__name__, "message": e.message,
                    "context": e.context}
    return {"outcome": "warn", "warning": warnings[0]} if warnings else {"outcome": "ok"}


def gen_enforce(r):
    out = []
    for n in range(N):
        i = {
            "service": r.choice(["Session Redis", "Qdrant", "Session id hashing"]) if r.random() < 0.6
            else rand_str(r, 12),
            "credential": credential(r),
            "env_var": r.choice(["SESSION_REDIS_PASSWORD", "QDRANT_API_KEY", "SESSION_ID_SECRET"])
            if r.random() < 0.6 else rand_str(r, 10),
            "min_length": r.choice([0, 0, 32]),
            "allow": r.choice(ALLOW),
        }
        out.append(case("security", "enforce", n, "evaluate", "json-ordered", i, enforce(i)))
    return out


GENERATORS = {"policy-check": gen_policy_check, "is-weak-secret": gen_is_weak, "enforce": gen_enforce}


def main() -> None:
    run(GENERATORS, OUT, "security")


if __name__ == "__main__":
    main()
