"""Generate conformance/fixtures/cli/*.json from the real continuum.cli (spec 08 section 4.3.11).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_cli.py
"""

from __future__ import annotations

import argparse
import contextlib
import io
import os
import re
import tempfile
from pathlib import Path
from unittest import mock

from _common import FIXTURES, case, run
from generate_pycompat import rand_str

from continuum import cli

OUT = FIXTURES
N = 60
# The bundled compose path depends on the install location, so cases pin it as an input.
COMPOSE = "/opt/continuum/infra/docker-compose.yml"
ACTIONS = ["up", "down", "ps", "logs", "config", "pull", "restart"]
MANAGED_KEYS = ["VECTOR_STORE_PROVIDER", "LANGFUSE_ENABLED", "TEMPORAL_ENABLED"]
OTHER_KEYS = ["OPENAI_API_KEY", "SESSION_ENABLED", "REDIS_URL", "MINIO_ROOT_PASSWORD", "LOG_LEVEL"]
VALUES = ["qdrant", "milvus", "true", "false", "", "x y", "changeme", "miniosecret", "MinioSecret"]


def env_line(r) -> str:
    roll = r.random()
    if roll < 0.15:
        return "# " + rand_str(r, 10).replace("\n", " ")
    if roll < 0.25:
        return ""
    key = r.choice(MANAGED_KEYS + OTHER_KEYS)
    value = r.choice(VALUES + ["%032x" % r.getrandbits(128)])
    return f"{r.choice(['', ' ', '  '])}{key}={value}"


def rand_env(r) -> str | None:
    if r.random() < 0.1:
        return None  # no .env file yet
    lines = [env_line(r) for _ in range(r.randint(0, 6))]
    if r.random() < 0.4:
        lines.insert(r.randint(0, len(lines)), cli.render_managed_block(r.choice(list(cli.PROFILES))))
    text = "\n".join(lines)
    return text + r.choice(["", "\n", "\n\n"])


def with_env_file(text: str | None, fn):
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / ".env"
        if text is not None:
            path.write_text(text)
        result = fn(path)
        return result, path.read_text() if path.exists() else None


def gen_managed_env(r):
    out = []
    for i in range(N):
        profile, text = r.choice(list(cli.PROFILES)), rand_env(r)
        warnings, new_text = with_env_file(text, lambda p: cli.apply_managed_env(p, profile))
        out.append(case("cli", "managed-env", i, "evaluate", "json-ordered", {"profile": profile, "env": text},
                        {"env": new_text, "warnings": warnings}, "apply_managed_env on a .env with this text"))
    return out


def gen_managed_block(r):
    return [case("cli", "managed-block", i, "encode", "bytes", {"profile": p}, cli.render_managed_block(p))
            for i, p in enumerate(cli.PROFILES)]


def gen_compose_argv(r):
    out = []
    with mock.patch.object(cli, "compose_file_path", lambda: Path(COMPOSE)):
        for i in range(N):
            inp = {
                "compose_file": COMPOSE,
                "action": r.choice(ACTIONS),
                "profile": r.choice([None, *cli.PROFILES]),
                "env_file": r.choice([None, "/work/.env", "/home/u ü/proj/.env"]),
                "extra_args": r.choice([None, [], ["-v"], ["-f", "redis-sdk"], ["--tail", "50"]]),
            }
            argv = cli.build_compose_command(
                inp["action"], inp["profile"],
                env_file=Path(inp["env_file"]) if inp["env_file"] else None, extra_args=inp["extra_args"],
            )
            out.append(case("cli", "compose-argv", i, "derive", "json-ordered", inp, argv))
    return out


def regex_escape(s: str) -> str:
    # Only the characters special in both Python re and JS RegExp, so the pattern is portable.
    return re.sub(r"([\\^$.|?*+()\[\]{}])", r"\\\1", s)


def gen_minio_secret(r):
    out = []
    for i in range(N):
        shell = r.choice([None, None, "", "miniosecret", "CHANGEME-now", "%032x" % r.getrandbits(128)])
        text = rand_env(r)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MINIO_ROOT_PASSWORD", None)
            if shell is not None:
                os.environ["MINIO_ROOT_PASSWORD"] = shell
            messages, new_text = with_env_file(text, cli.ensure_minio_secret)
        # The generated password is random: the pattern matches any 64 hex chars in its place.
        rendered = "\n".join(messages) + "\n---\n" + (new_text if new_text is not None else "<absent>")
        parts = re.split(r"(?<=MINIO_ROOT_PASSWORD=)[0-9a-f]{64}(?=\n)", rendered)
        pattern = "^" + "[0-9a-f]{64}".join(regex_escape(p) for p in parts) + "$"
        assert re.fullmatch(pattern, rendered, re.DOTALL)
        out.append(case("cli", "minio-secret", i, "evaluate", "regex", {"shell": shell, "env": text}, pattern,
                        "messages joined by newline, then ---, then the .env text (<absent> if none)"))
    return out


def parser_spec(p) -> dict:
    """The option names, choices and defaults of an argparse parser (what --json-spec prints)."""
    spec: dict = {"arguments": [], "options": [], "commands": {}}
    for a in p._actions:
        if isinstance(a, argparse._HelpAction):
            continue
        if isinstance(a, argparse._SubParsersAction):
            spec["commands"] = {name: parser_spec(sub) for name, sub in a.choices.items()}
            continue
        choices = list(a.choices) if a.choices else None
        if a.option_strings:
            spec["options"].append({"flags": list(a.option_strings), "takes_value": a.nargs != 0,
                                    "repeatable": isinstance(a, argparse._AppendAction),
                                    "choices": choices, "default": a.default})
        else:
            spec["arguments"].append({"name": a.dest, "required": a.nargs not in ("?", "*"),
                                      "choices": choices, "default": a.default})
    return spec


def json_spec(i) -> dict:
    return {"prog": "continuum", **parser_spec(cli.build_parser())}


def gen_json_spec(r):
    inp = {"argv": ["--json-spec"]}
    return [case("cli", "json-spec", 0, "derive", "json-ordered", inp, json_spec(inp),
                 "the parser definition from build_parser(); help text is not compared")]


ARGV_TOKENS = ["up", "down", "status", "logs", "config-path", "mcp", "inspect", "diff", "approve", "rename",
               "minimal", "standard", "full", "bogus", "redis-sdk", "-v", "--volumes", "-f", "--follow", "-h",
               "--help", "--pins", "p.json", "--tool", "--all", "--name", "--record", "--write-pins", "--nope"]
COMMANDS = [["up"], ["down"], ["status"], ["logs"], ["config-path"], ["mcp"], ["mcp", "inspect"],
            ["mcp", "diff"], ["mcp", "approve"], ["mcp", "rename"], []]


def parse_exit(i):
    """parse_args outcome: "ok" when it parses, else the SystemExit code (help 0, usage error 2)."""
    argv = i["argv"]
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            cli.build_parser().parse_args(argv)
        except SystemExit as e:
            return e.code
    return "ok"


def gen_exit_code(r):
    out = []
    for i in range(N):
        argv = r.choice(COMMANDS) + [r.choice(ARGV_TOKENS) for _ in range(r.randint(0, 3))]
        out.append(case("cli", "exit-code", i, "evaluate", "json", {"argv": argv}, parse_exit({"argv": argv}),
                        '"ok" when the argv parses, else the exit code (help 0, usage error 2)'))
    return out


def docker_missing(i) -> dict:
    """`continuum up` with PATH holding only a failing docker (daemon) or nothing."""
    with tempfile.TemporaryDirectory() as bin_dir, tempfile.TemporaryDirectory() as cwd:
        if i["daemon"]:
            fake = Path(bin_dir) / "docker"
            fake.write_text("#!/bin/sh\nexit 1\n")
            fake.chmod(0o755)
        err, old_cwd = io.StringIO(), os.getcwd()
        os.chdir(cwd)
        try:
            with mock.patch.dict(os.environ, {"PATH": bin_dir}), contextlib.redirect_stderr(err):
                code = cli.main(i["argv"])
        finally:
            os.chdir(old_cwd)
        return {"code": code, "stderr": err.getvalue(), "env_written": (Path(cwd) / ".env").exists()}


def gen_docker_missing(r):
    out = []
    for i in range(12):
        inp = {"argv": ["up", *r.choice([[], ["minimal"], ["standard"], ["full"]])], "daemon": r.random() < 0.5}
        out.append(case("cli", "docker-missing", i, "evaluate", "json-ordered", inp, docker_missing(inp),
                        "PATH holds only a failing docker (daemon) or nothing; .env must stay untouched"))
    return out


# The Python conformance runner reuses these for the cases above.
ADAPTERS = {"json-spec": json_spec, "exit-code": parse_exit, "docker-missing": docker_missing}

GENERATORS = {
    "managed-block": gen_managed_block,
    "managed-env": gen_managed_env,
    "compose-argv": gen_compose_argv,
    "minio-secret": gen_minio_secret,
    "json-spec": gen_json_spec,
    "exit-code": gen_exit_code,
    "docker-missing": gen_docker_missing,
}


def main() -> None:
    run(GENERATORS, OUT, "cli")


if __name__ == "__main__":
    main()
