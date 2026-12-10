"""Generate conformance/fixtures/context-window/*.json from the real continuum.llm.context_window
(spec 03 section 3.8).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_context_window.py

count-tokens   ContextWindowManager.count_tokens over generated messages (string and block-list
               content: text, tool_use, nested tool_result, non-dict blocks; OpenAI tool_calls; odd
               roles; tiktoken special-token text that forces the chars // 4 fallback) and models
               that map to cl100k_base, o200k_base, o200k_harmony or the cl100k fallback
model-limits   get_model_limits(model, buffer).to_dict() over table keys, families, gateway tiers,
               provider prefixes, case changes and unknown ids (the Gemini API lookup is stubbed
               out: the sync TS port never makes it)
truncate       truncate_messages over every strategy with tight buffers so truncation happens, tool
               pairs at the boundary, and NONE raising ValueError

Needs the cl100k_base and o200k_base tiktoken files (cached by tiktoken on first use).
"""

from __future__ import annotations

from _common import FIXTURES, case, error, run
from generate_pycompat import rand_key, rand_str, rand_value

from continuum.llm.context_window import ContextWindowManager, TruncationStrategy

OUT = FIXTURES
N = 200
AREA = "context-window"



class NoApi(ContextWindowManager):
    """No network from the generator: the TS sync path skips the Gemini model-info API too."""

    def _fetch_gemini_limits(self, model):
        return None


COUNT_MODELS = ["gpt-4o", "gpt-4o-mini", "gpt-4", "gpt-4-0613", "gpt-3.5-turbo", "gpt-5-mini",
                "gpt-5.2-chat-latest", "o1", "o3-mini", "o4-mini-2025", "gpt-4.1-nano", "chatgpt-4o-latest",
                "openai/gpt-4o", "azure/gpt-4", "gpt-oss-120b", "claude-sonnet-4-5",
                "anthropic/claude-opus-4-8", "gemini/gemini-2.5-flash", "nonexistent-model-xyz", ""]
# Pieces where the split patterns differ between regex engines: Unicode whitespace (U+0085 is
# whitespace to Rust but not to JS, U+FEFF the reverse), case-folded contractions (U+017F), digit
# runs, trailing whitespace and newlines, "/" after punctuation (o200k), marks and title case.
TRICKY = [" ", "  ", "\t", "\n", "\r\n", "\u0085", "\ufeff", "\u00a0", "\u3000", "\u2028", "'", "'s", "'S",
          "'\u017f", "'LL", "'Re", "'vE", "'d", "'M", "'T", "1", "12345", "/", "./", "!!", "?\n", "a", "Ab",
          "ABc", "\u00c0\u00c9", "e\u0301", "\u01c5x", "\u65e5\u672c", "\U0001f642", "\u03a3\u03c2", "word"]
SPECIAL_TEXT = ["<|endoftext|>", "<|endofprompt|>", "<|start|>", "<|fim_prefix|>", "<|im_start|>"]


def text(r):
    roll = r.random()
    if roll < 0.05:
        return rand_str(r, 4) + r.choice(SPECIAL_TEXT) + rand_str(r, 4)
    if roll < 0.4:
        return "".join(r.choice(TRICKY) for _ in range(r.randint(0, 30)))
    if roll < 0.5:
        return " ".join(r.choice(["word", "hello", "world", "tool", "x", "naïve", "日本語", "🙂"])
                        for _ in range(r.randint(0, 40)))
    return rand_str(r, 30)


def block(r):
    roll = r.random()
    if roll < 0.35:
        return {"type": "text", "text": text(r)}
    if roll < 0.5:
        return {"type": "tool_use", "id": rand_str(r, 6), "name": rand_str(r, 6),
                "input": {rand_key(r): rand_value(r) for _ in range(r.randint(0, 3))}}
    if roll < 0.65:
        return {"type": "tool_result", "tool_use_id": rand_str(r, 6),
                "content": r.choice([text(r), [{"type": "text", "text": text(r)}]])}
    if roll < 0.8:
        return r.choice([text(r), r.randint(-1000, 1000), None, True])
    return {rand_key(r): rand_value(r) for _ in range(r.randint(0, 3))}


def tool_calls(r):
    return [{"id": rand_str(r, 6), "type": "function",
             "function": {"name": rand_str(r, 6), "arguments": text(r)}} for _ in range(r.randint(0, 2))]


def message(r):
    m = {}
    roll = r.random()
    if roll < 0.9:
        m["role"] = r.choice(["system", "user", "assistant", "tool", "developer"])
    elif roll < 0.95:
        m["role"] = r.choice([None, 3])  # makes tiktoken raise: the chars // 4 fallback
    c = r.random()
    if c < 0.5:
        m["content"] = text(r)
    elif c < 0.75:
        m["content"] = [block(r) for _ in range(r.randint(0, 3))]
    elif c < 0.85:
        m["content"] = r.choice([None, "", [], {}, 0])
    elif c < 0.9:
        m["content"] = rand_value(r)
    if r.random() < 0.3:
        m["tool_calls"] = r.choice([tool_calls(r), [], None, "calls"])
    return m


def gen_count(r):
    out = []
    for n in range(2 * N):
        msgs = [message(r) for _ in range(r.randint(0, 5))]
        model = r.choice(COUNT_MODELS)
        expected = NoApi().count_tokens(msgs, model)
        out.append(case(AREA, "count-tokens", n, "encode", "json", {"messages": msgs, "model": model},
                        expected))
    return out


LIMIT_KEYS = [k for k in ContextWindowManager.DEFAULT_LIMITS] + list(ContextWindowManager.FAMILY_DEFAULTS)


def rand_model(r):
    roll = r.random()
    if roll < 0.6:
        m = r.choice(LIMIT_KEYS)
        m = r.choice(["", "", "openai/", "anthropic/", "gemini/", "google/", "x-"]) + m
        m += r.choice(["", "", "-mini", "-2024-08-06", ".1", "-latest", "/x"])
    elif roll < 0.8:
        m = r.choice(["auto/cheap", "auto/frontier", "o1-preview", "google/palm-2", "totally-unknown", "",
                      "GPT-4O", "Claude-Opus-4-8", "GEMINI-9", "my-o3-thing", "foo/gpt"])
    else:
        m = rand_str(r, 10)
    if r.random() < 0.2:
        m = "".join(ch.upper() if r.random() < 0.5 else ch for ch in m)
    return m


def gen_limits(r):
    out = []
    for n in range(N):
        model = rand_model(r)
        buf = r.choice([None, None, 0.0, 0.1, 0.25, 0.3, 0.5, 0.9, 0.05])
        mgr = NoApi(default_buffer_percent=r.choice([0.25, 0.2]))
        inp = {"model": model, "buffer": buf, "default_buffer_percent": mgr._default_buffer_percent}
        out.append(case(AREA, "model-limits", n, "encode", "json-ordered", inp,
                        mgr.get_model_limits(model, buf).to_dict()))
    return out


STRATEGIES = [s.value for s in TruncationStrategy]


def trunc_message(r):
    roll = r.random()
    if roll < 0.25:
        return {"role": "system", "content": text(r)}
    if roll < 0.5:
        return {"role": "user", "content": text(r)}
    if roll < 0.65:
        return {"role": "assistant", "content": text(r)}
    if roll < 0.75:
        return {"role": "assistant", "content": "", "tool_calls": tool_calls(r) or [{"id": "c"}]}
    if roll < 0.85:
        return {"role": "tool", "tool_call_id": rand_str(r, 4), "content": text(r)}
    if roll < 0.92:
        return {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": text(r)}]}
    return {"role": "assistant", "content": [block(r)]}


def gen_truncate(r):
    out = []
    for n in range(N):
        msgs = [trunc_message(r) for _ in range(r.randint(0, 10))]
        model = r.choice(["gpt-4", "gpt-4o", "claude-3-haiku", "unknown-model"])
        buf = r.choice([0.97, 0.98, 0.99, 0.995, 0.999, None])
        strategy = r.choice(STRATEGIES + [None])
        inp = {"messages": msgs, "model": model, "strategy": strategy, "buffer": buf}
        try:
            got, res = NoApi().truncate_messages(
                msgs, model, TruncationStrategy(strategy) if strategy else None, buf)
            expected = {"messages": got, "result": res.to_dict()}
        except ValueError as e:
            expected = error(e)
        out.append(case(AREA, "truncate", n, "encode", "json-ordered", inp, expected))
    return out


GENERATORS = {"count-tokens": gen_count, "model-limits": gen_limits, "truncate": gen_truncate}


def main() -> None:
    run(GENERATORS, OUT, AREA)


if __name__ == "__main__":
    main()
