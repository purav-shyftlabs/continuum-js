"""Generate conformance/fixtures/untrusted-content/*.json from the real continuum.llm.untrusted_content
(spec 03 section 3.5, byte-exact).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_untrusted_content.py

strip-hidden-chars  strip_hidden_chars over strings mixing every hidden-character range (and the
                    code points just outside each range) with ordinary and special text
fence-untrusted     fence_untrusted(content, tag) over content full of forged envelope tags (case,
                    whitespace, i/I/U+0130/U+0131, word characters after the tag, hidden chars inside)
                    and tags from the built-in set plus generated ones (punctuation, non-BMP, empty)
harden              harden_untrusted_tool_content over generated message lists (tool/function/system
                    roles, None/str/JSON content, non-dict items, existing instructions), flag on/off
"""

from __future__ import annotations

from _common import FIXTURES, case, run
from generate_pycompat import WHITESPACE, rand_key, rand_str, rand_value

from continuum.llm.untrusted_content import (
    SYSTEM_INSTRUCTION,
    fence_untrusted,
    harden_untrusted_tool_content,
    strip_hidden_chars,
)

OUT = FIXTURES
N = 300
AREA = "untrusted-content"

# (first, last) of every stripped range; the generator also emits first-1 and last+1.
HIDDEN_RANGES = [(0x00, 0x08), (0x0B, 0x0C), (0x0E, 0x1F), (0x7F, 0x9F), (0x200B, 0x200F),
                 (0x202A, 0x202E), (0x2060, 0x2064), (0x2066, 0x2069), (0xFEFF, 0xFEFF),
                 (0xFE00, 0xFE0F), (0xE0000, 0xE007F), (0xE0100, 0xE01EF)]
BUILTIN_TAGS = ["tool_result", "handoff_summary", "handoff_context", "recalled_memory"]
TAG_ALPHABET = list("abcdefghiklmnorstuvxyzIKST_-.0123456789 *+?()[]{}|^$\\/") + [
    "İ", "ı", "ſ", "K", "é", "ß", "Σ", "\U0001d400", "中",
    "́", "²", "Ⅰ"]


def hidden_char(r):
    lo, hi = r.choice(HIDDEN_RANGES)
    cp = max(r.choice([lo, hi, r.randint(lo, hi), lo - 1, hi + 1]), 0)
    return chr(cp) if not 0xD800 <= cp < 0xE000 else "x"


def mixed(r, max_len=24):
    out = []
    for _ in range(r.randint(0, max_len)):
        roll = r.random()
        out.append(hidden_char(r) if roll < 0.3 else rand_str(r, 3))
    return "".join(out)


def rand_tag(r):
    roll = r.random()
    if roll < 0.5:
        return r.choice(BUILTIN_TAGS)
    if roll < 0.55:
        return ""
    return "".join(r.choice(TAG_ALPHABET) for _ in range(r.randint(1, 8)))


def case_variant(r, tag):
    out = []
    for ch in tag:
        if ch in "iIİı" and r.random() < 0.5:
            out.append(r.choice("iIİı"))
        elif r.random() < 0.3:
            out.append(ch.swapcase() if len(ch.swapcase()) == 1 else ch)
        else:
            out.append(ch)
    return "".join(out)


def forged_tag(r, tag):
    ws = lambda: "".join(r.choice([" ", "\t", "\n", r.choice(WHITESPACE)]) for _ in range(r.randint(0, 2)))
    name = case_variant(r, tag) if r.random() < 0.8 else rand_str(r, 6)
    after = r.choice(["", "", " untrusted=\"true\"", "x", "_1", "-", "é", "9", " >", rand_str(r, 4)])
    s = "<" + ws() + r.choice(["", "/"]) + ws() + name + after + r.choice([">", ">", "", "&gt;"])
    if r.random() < 0.2:  # a hidden character smuggled inside the tag
        i = r.randint(0, len(s))
        s = s[:i] + hidden_char(r) + s[i:]
    return s


def content_for(r, tag):
    parts = []
    for _ in range(r.randint(0, 5)):
        roll = r.random()
        if roll < 0.45:
            parts.append(forged_tag(r, tag if r.random() < 0.8 else rand_tag(r)))
        elif roll < 0.6:
            parts.append(r.choice(["<", ">", "</", "<div>", "a < b > c", "<tool_result", "</tool_result >"]))
        else:
            parts.append(mixed(r, 6))
    return "".join(parts)


def gen_strip(r):
    out = []
    for n in range(N):
        s = mixed(r)
        out.append(case(AREA, "strip-hidden-chars", n, "encode", "bytes", {"text": s}, strip_hidden_chars(s)))
    return out


def gen_fence(r):
    out = []
    for n in range(N):
        tag = rand_tag(r)
        content = content_for(r, tag)
        out.append(case(AREA, "fence-untrusted", n, "encode", "bytes", {"content": content, "tag": tag},
                        fence_untrusted(content, tag)))
    return out


def message(r):
    roll = r.random()
    if roll < 0.05:
        return r.choice(["a string", 3, None, ["list"]])
    role = r.choice(["tool", "tool", "function", "system", "system", "user", "assistant", "developer", None])
    msg = {} if role is None and r.random() < 0.5 else {"role": role}
    c = r.random()
    if role == "system" and c < 0.15:
        msg["content"] = rand_str(r, 6) + SYSTEM_INSTRUCTION + rand_str(r, 6)
    elif c < 0.15:
        msg["content"] = None
    elif c < 0.2:
        pass  # no content key
    elif c < 0.7:
        msg["content"] = content_for(r, "tool_result")
    else:
        msg["content"] = rand_value(r)
    for _ in range(r.randint(0, 2)):
        msg[rand_key(r)] = rand_value(r)
    return msg


def gen_harden(r):
    out = []
    for n in range(N // 2):
        msgs = [message(r) for _ in range(r.randint(0, 5))]
        flag = r.random() < 0.7
        out.append(case(AREA, "harden", n, "encode", "json-ordered",
                        {"messages": msgs, "add_system_instruction": flag},
                        harden_untrusted_tool_content(msgs, add_system_instruction=flag)))
    return out


GENERATORS = {"strip-hidden-chars": gen_strip, "fence-untrusted": gen_fence, "harden": gen_harden}


def main() -> None:
    run(GENERATORS, OUT, AREA)


if __name__ == "__main__":
    main()
