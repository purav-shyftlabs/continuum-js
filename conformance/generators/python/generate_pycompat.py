"""Generate the pycompat golden fixtures from the real CPython.

Writes conformance/fixtures/pycompat/<name>.json (spec 08 section 4.2 case files, one JSON array
per file). Inputs come from a fixed-seed generator, so the output is identical on every run.

    PYTHONDONTWRITEBYTECODE=1 python3.13 conformance/generators/python/generate_pycompat.py

Only the standard library is used. The case set targets Python 3.13 (Unicode 15.1).
"""

from __future__ import annotations

import datetime as dt
import fnmatch
import json
import math
import random
import sys
import unicodedata
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "fixtures" / "pycompat"
GENERATED_BY = {"sdk": "python", "version": "2.1.0", "sha": "fa2f7de"}
SEED = 20261210
N = 200

# Characters that exercise quoting, escaping, whitespace and case rules.
SPECIAL = (
    list("'\"\\\n\r\t\x00\x07\x0b\x0c\x1b\x1c\x1f\x7f\x85\xa0\xad ")
    + [" ", " ", " ", "​", " ", " ", " ", " ", "　"]
    + ["﻿", "", "͸", "￿", "\U0010ffff", "\U000e0001"]
    + ["é", "ß", "İ", "ﬁ", "Σ", "ς", "ǅ", "ŉ", "Ꭰ", "ꭰ", "ẞ", "K", "Å", "😀", "𝔘", "𐐀", "中"]
)
WHITESPACE = [chr(c) for c in range(0x110000) if chr(c).isspace()]


def assigned(cp: int) -> bool:
    return not 0xD800 <= cp < 0xE000 and unicodedata.category(chr(cp)) != "Cn"


def rand_char(r: random.Random) -> str:
    roll = r.random()
    if roll < 0.35:
        return chr(r.randint(0x20, 0x7E))
    if roll < 0.55:
        return r.choice(SPECIAL)
    if roll < 0.65:
        return r.choice(WHITESPACE)
    hi = 0xFFFF if roll < 0.85 else 0x10FFFF
    while True:
        cp = r.randint(0x80, hi)
        if assigned(cp):
            return chr(cp)


def rand_str(r: random.Random, max_len: int = 12) -> str:
    return "".join(rand_char(r) for _ in range(r.randint(0, max_len)))


def rand_key(r: random.Random) -> str:
    # JS objects reorder integer-like keys, so dict keys in shared data must not look like indices.
    while True:
        k = rand_str(r, 6)
        if not (k.isascii() and k.isdigit()):
            return k


def rand_float(r: random.Random) -> float:
    roll = r.random()
    if roll < 0.3:
        return r.uniform(-1000, 1000)
    if roll < 0.5:
        return r.uniform(-1, 1) * 10 ** r.randint(-12, 22)
    if roll < 0.7:
        return r.randint(-(10**6), 10**6) / 2 ** r.randint(1, 12)  # exact binary fractions (ties)
    if roll < 0.8:
        return r.choice([0.1, 0.5, 1e-05, 1e-4, 1e16, 1e15, 123456789012345.6, 2.5e-308, 5e-324])
    return r.random() * 10 ** r.randint(-6, 6)


def nonintegral_float(r: random.Random) -> float:
    # JS cannot tell 1.0 from 1, so shared data avoids integral floats (spec 03 section 4.16).
    while True:
        x = rand_float(r)
        if not x.is_integer() and math.isfinite(x):
            return x


def rand_scalar(r: random.Random):
    roll = r.random()
    if roll < 0.4:
        return rand_str(r)
    if roll < 0.6:
        return r.randint(-(2**53) + 1, 2**53 - 1) if r.random() < 0.3 else r.randint(-1000, 1000)
    if roll < 0.8:
        return nonintegral_float(r)
    return r.choice([None, True, False])


def rand_value(r: random.Random, depth: int = 0):
    roll = r.random()
    if depth >= 3 or roll < 0.5:
        return rand_scalar(r)
    if roll < 0.75:
        return [rand_value(r, depth + 1) for _ in range(r.randint(0, 4))]
    return {rand_key(r): rand_value(r, depth + 1) for _ in range(r.randint(0, 4))}


def case(area_id: str, i: int, kind: str, compare: str, input_, expected, notes: str | None = None):
    c = {
        "id": f"pycompat.{area_id}.{i:04d}",
        "area": "pycompat",
        "kind": kind,
        "compare": compare,
        "input": input_,
        "expected": expected,
        "generated_by": GENERATED_BY,
    }
    if notes:
        c["notes"] = notes
    return c


def float_input(x: float):
    return x if math.isfinite(x) else repr(x)  # "nan", "inf", "-inf" (not valid JSON numbers)


def gen_repr(r):
    out = [case("repr", i, "encode", "bytes", {"value": v}, repr(v)) for i, v in
           enumerate([rand_value(r) for _ in range(N)])]
    # Every SPECIAL character on its own, so each escape rule is pinned.
    out += [case("repr", N + i, "encode", "bytes", {"value": ch}, repr(ch)) for i, ch in enumerate(SPECIAL)]
    return out


def gen_json(r):
    out = []
    for i in range(N):
        v = rand_value(r)
        sort_keys, ensure_ascii = r.random() < 0.5, r.random() < 0.7
        inp = {"value": v, "sort_keys": sort_keys, "ensure_ascii": ensure_ascii}
        out.append(case("json-dumps", i, "encode", "bytes", inp,
                        json.dumps(v, sort_keys=sort_keys, ensure_ascii=ensure_ascii)))
    return out


def gen_isoformat(r):
    lo = int(dt.datetime(1700, 1, 1, tzinfo=dt.UTC).timestamp()) * 10**6
    hi = int(dt.datetime(2250, 1, 1, tzinfo=dt.UTC).timestamp()) * 10**6
    out = []
    for i in range(N):
        us = r.randint(lo, hi)
        roll = r.random()
        if roll < 0.25:
            us -= us % 10**6  # microsecond == 0: Python omits the fraction
        elif roll < 0.5:
            us -= us % 1000  # millisecond precision, what JS Date has
        t = dt.datetime(1970, 1, 1, tzinfo=dt.UTC) + dt.timedelta(microseconds=us)
        out.append(case("isoformat", i, "encode", "bytes", {"epoch_us": us}, t.isoformat(),
                        "microsecond==0 omits the fraction" if us % 10**6 == 0 else None))
    return out


def gen_float_str(r):
    xs = [rand_float(r) for _ in range(N)]
    xs += [math.nan, math.inf, -math.inf, -0.0, 0.0, 1.0, 3.0, 1e16, 1e22, 1e-05, 0.5, 1e300, -1e-7]
    xs += [float(r.randint(-(10**18), 10**18)) for _ in range(20)]
    return [case("float-str", i, "encode", "bytes", {"value": float_input(x)}, str(x)) for i, x in enumerate(xs)]


FN_ALPHABET = list("ab-!]^[*?\\/.&~|:_") + ["é", "😀", "Z", "0"]


def rand_pattern(r: random.Random) -> str:
    return "".join(r.choice(FN_ALPHABET) for _ in range(r.randint(0, 10)))


def rand_name(r: random.Random, pat: str) -> str:
    # Half the names are built from the pattern so that matches are common.
    if r.random() < 0.5:
        return rand_pattern(r)
    out = []
    for ch in pat:
        if ch == "*":
            out.append("".join(r.choice(FN_ALPHABET + ["\n"]) for _ in range(r.randint(0, 3))))
        elif ch == "?":
            out.append(r.choice(FN_ALPHABET + ["\n"]))
        elif ch not in "[]!":
            out.append(ch)
    return "".join(out)


def gen_fnmatch(r):
    out = []
    realistic = ["llm:gemini*", "tool:*", "memory:*/private", "llm:gemini/gemini-2.5-flash", "*", "?", "tool:server__*"]
    for i in range(400):
        pat = realistic[i] if i < len(realistic) else rand_pattern(r)
        name = rand_name(r, pat)
        expected = {"match": fnmatch.fnmatchcase(name, pat), "translate": fnmatch.translate(pat)}
        out.append(case("fnmatch", i, "evaluate", "json", {"name": name, "pattern": pat}, expected,
                        "POSIX semantics (case-sensitive, no normcase)"))
    return out


def gen_casefold(r):
    cased = "".join(chr(c) for c in range(0x110000)
                    if assigned(c) and (chr(c).casefold() != chr(c) or chr(c).lower() != chr(c)
                                        or chr(c).upper() != chr(c)))
    out = [case("casefold", 0, "encode", "bytes", {"value": cased}, cased.casefold(),
                "every cased code point in Unicode " + unicodedata.unidata_version)]
    for i in range(1, N):
        s = rand_str(r, 16)
        out.append(case("casefold", i, "encode", "bytes", {"value": s}, s.casefold()))
    return out


def gen_strip(r):
    edge = WHITESPACE + ["﻿", "​", "\x00"]
    out = []
    for i in range(N):
        pad = lambda: "".join(r.choice(edge) for _ in range(r.randint(0, 4)))  # noqa: E731
        s = pad() + rand_str(r, 8) + pad()
        out.append(case("strip", i, "encode", "bytes", {"value": s}, s.strip()))
    return out


def gen_len(r):
    out = []
    for i in range(N):
        s = rand_str(r, 16)
        n = len(s)
        start = r.choice([None, r.randint(-n - 3, n + 3)])
        stop = r.choice([None, r.randint(-n - 3, n + 3)])
        out.append(case("len", i, "encode", "json", {"value": s, "start": start, "stop": stop},
                        {"len": len(s), "slice": s[start:stop]}))
    return out


def printf_arg(r, conv):
    if conv in "sr":
        return rand_value(r, 1)
    if conv in "di":
        return r.choice([r.randint(-(10**9), 10**9), nonintegral_float(r), True, False])
    return r.choice([nonintegral_float(r), r.randint(-1000, 1000), True])


def gen_printf(r):
    out = []
    for i in range(N):
        parts, args = [], []
        for _ in range(r.randint(0, 4)):
            parts.append(rand_str(r, 5).replace("%", ""))
            conv = r.choice(["s", "r", "d", "i", "f", ".Nf", "%"])
            if conv == ".Nf":
                parts.append(f"%.{r.randint(0, 8)}f")
                args.append(printf_arg(r, "f"))
            elif conv == "%":
                parts.append("%%")
            else:
                parts.append("%" + conv)
                args.append(printf_arg(r, conv))
        fmt = "".join(parts) + rand_str(r, 4).replace("%", "")
        roll = r.random()
        if roll < 0.08 and args:
            args.pop()  # too few arguments
        elif roll < 0.12:
            args.append(rand_scalar(r))  # too many arguments
        elif roll < 0.16 and args:
            args[0] = r.choice([None, "x", [1]])  # wrong type for %d / %f (fine for %s / %r)
        try:
            # logging: `msg % args` only when there are args.
            expected = fmt % tuple(args) if args else fmt
        except (TypeError, ValueError) as e:
            expected = {"error": type(e).__name__}
        out.append(case("printf", i, "encode", "bytes", {"format": fmt, "args": args}, expected))
    return out


def gen_round(r):
    out = []
    for i in range(N):
        x = rand_float(r)
        nd = r.randint(0, 6)
        if r.random() < 0.3:  # odd multiples of 2**-(nd+1) are exact decimal ties at digit nd+1
            x = (2 * r.randint(-(10**6), 10**6) + 1) / 2 ** (nd + 1)
        out.append(case("round", i, "derive", "json", {"value": x, "ndigits": nd}, round(x, nd),
                        "round-half-even on the exact binary value"))
    return out


def gen_json_default_str(r):
    # json.dumps(data, default=str) as trace_context.truncate_data measures it (spec 06 section 3.2).
    # Datetimes stand in for non-JSON leaves; the input carries them as {"$datetime_ms": epoch_ms}
    # (ms precision, what JS Date holds) and str(datetime) renders them with a space separator.
    def leaf(r):
        if r.random() < 0.3:
            ms = r.randint(-(10**12), 10**13)
            if r.random() < 0.3:
                ms -= ms % 1000  # microsecond == 0: str() omits the fraction
            t = dt.datetime(1970, 1, 1, tzinfo=dt.UTC) + dt.timedelta(milliseconds=ms)
            return {"$datetime_ms": ms}, t
        v = rand_value(r)
        return v, v

    out = []
    for i in range(30):
        wire, data = {}, {}
        for _ in range(r.randint(1, 4)):
            k = rand_key(r)
            items = [leaf(r) for _ in range(r.randint(0, 3))]
            wire[k] = [w for w, _ in items]
            data[k] = [d for _, d in items]
        s = json.dumps(data, default=str)
        out.append(case("json-dumps-default", i, "encode", "json", {"value": wire},
                        {"json": s, "len": len(s)}, "json.dumps(default=str)"))
    return out


def gen_repr_codepoints(r):
    # repr() of single code points: every edge of the non-printable ranges plus random ones, so the
    # escape table is pinned to Python's Unicode version, not the JS engine's. No surrogates (two
    # lone halves in one JS string would pair up).
    edges = set()
    prev = False
    for c in range(0x80, 0x110001):
        np = c < 0x110000 and not chr(c).isprintable()
        if np != prev:
            edges.update({c - 1, c})
        prev = np
    cps = sorted(edges) + [r.randint(0x80, 0x10FFFF) for _ in range(N)]
    cps = [c for c in cps if 0x80 <= c < 0x110000 and not 0xD800 <= c < 0xE000]
    chunks = ["".join(chr(c) for c in cps[i:i + 16]) for i in range(0, len(cps), 16)]
    return [case("repr-codepoints", i, "encode", "bytes", {"value": s}, repr(s),
                 "Unicode " + unicodedata.unidata_version) for i, s in enumerate(chunks)]


def gen_fromisoformat(r):
    # datetime.fromisoformat round trips, including out-of-range UTC offsets (|offset| >= 24h fails).
    out = []
    for i in range(N):
        base = f"{r.randint(1, 9999):04d}-{r.randint(1, 12):02d}-{r.randint(1, 28):02d}T{r.randint(0, 23):02d}:{r.randint(0, 59):02d}:{r.randint(0, 59):02d}"
        if r.random() < 0.3:
            base += f".{r.randint(0, 999999):06d}"
        sign = r.choice("+-")
        hh = r.choice([r.randint(0, 23), r.randint(20, 30), r.randint(0, 99)])
        off = f"{sign}{hh:02d}:{r.randint(0, 99 if r.random() < 0.3 else 59):02d}"
        if r.random() < 0.3:
            off += f":{r.randint(0, 99 if r.random() < 0.3 else 59):02d}"
        s = base + off
        try:
            expected = dt.datetime.fromisoformat(s).isoformat()
        except ValueError as e:
            expected = {"error": type(e).__name__, "message": str(e)}
        out.append(case("fromisoformat", i, "decode", "bytes", {"value": s}, expected))
    return out


def gen_json_loads(r):
    # json.dumps(json.loads(text)) keeps integers of any size exactly.
    def big(r):
        return r.choice([-1, 1]) * r.randint(2**53 - 3, 10 ** r.randint(16, 40))

    def value(r, depth=0):
        roll = r.random()
        if depth >= 3 or roll < 0.4:
            return big(r) if r.random() < 0.6 else rand_scalar(r)
        if roll < 0.7:
            return [value(r, depth + 1) for _ in range(r.randint(0, 4))]
        return {rand_key(r): value(r, depth + 1) for _ in range(r.randint(0, 4))}

    out = []
    for i in range(N):
        text = json.dumps(value(r))
        out.append(case("json-loads", i, "decode", "bytes", {"text": text}, json.dumps(json.loads(text)),
                        "integers beyond 2**53 stay exact"))
    return out


GENERATORS = {
    "repr": gen_repr,
    "json-dumps": gen_json,
    "json-dumps-default": gen_json_default_str,
    "isoformat": gen_isoformat,
    "float-str": gen_float_str,
    "fnmatch": gen_fnmatch,
    "casefold": gen_casefold,
    "strip": gen_strip,
    "len": gen_len,
    "printf": gen_printf,
    "round": gen_round,
    "repr-codepoints": gen_repr_codepoints,
    "fromisoformat": gen_fromisoformat,
    "json-loads": gen_json_loads,
}


def main() -> None:
    if sys.version_info[:2] != (3, 13):
        sys.exit("generate_pycompat.py must run on Python 3.13 (fixtures pin its Unicode and fnmatch)")
    OUT.mkdir(parents=True, exist_ok=True)
    for name, gen in GENERATORS.items():
        cases = gen(random.Random(f"{SEED}:{name}"))
        path = OUT / f"{name}.json"
        path.write_text(json.dumps(cases, indent=2, ensure_ascii=True, allow_nan=False) + "\n")
        print(f"{path.relative_to(OUT.parents[1])}: {len(cases)} cases")


if __name__ == "__main__":
    main()
