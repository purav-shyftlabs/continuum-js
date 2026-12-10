"""Generate conformance/fixtures/eval-scripts/*.json from the real TaxPilot dataset scripts (spec 07 WP9).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_eval_scripts.py

source-type-guard     _require_known_source_type of both modules: the value, or the ValueError text.
clean-section-label   generate_eval_dataset._clean_section_label over generated Cornell labels.
expected-output       generate_eval_dataset.make_expected_output per source type.
citations-to-context  _citations_to_context (identical in both modules).
sse-stream            call_rag_api over an httpx MockTransport streaming generated SSE chunks
                      (token/done events, junk, comments, non-JSON, CR/LF variants, HTTP errors).
csv                   csv.DictReader over csv.writer output (quotes, commas, newlines, short rows).
build-doc-context     build_golden_dataset.build_doc_context for <= MAX_CHUNKS_PER_DOC chunks (the
                      larger case samples with the unseeded global random, so it is not reproducible).
print-summary         print_summary stdout of both modules (their column widths differ).
"""

from __future__ import annotations

import asyncio
import contextlib
import csv
import io
import json
import random

import httpx
from _common import FIXTURES, case, error, run
from generate_pycompat import rand_str

from continuum.evaluation import build_golden_dataset as bgd
from continuum.evaluation import generate_eval_dataset as ged
from continuum.evaluation.types import EvalResult

OUT = FIXTURES
AREA = "eval-scripts"
N = 80
MODULES = {"build_golden_dataset": bgd, "generate_eval_dataset": ged}
TYPES = sorted(bgd.ALLOWED_SOURCE_TYPES)
WS = ["", " ", "  ", "\t", " ", "　"]


def pick(r: random.Random, *xs):
    return r.choice(xs)


def gen_guard(r: random.Random) -> list[dict]:
    out = []
    hostile = ["irc'; DROP TABLE tax_law_chunks; --", "irc' OR '1'='1", "unknown_source", "", "IRC", "irc "]
    for i in range(N):
        mod = pick(r, *MODULES)
        st = r.choice(TYPES) if r.random() < 0.4 else (r.choice(hostile) if r.random() < 0.5 else rand_str(r))
        try:
            exp = MODULES[mod]._require_known_source_type(st)
        except ValueError as e:
            exp = error(e)
        out.append(case(AREA, "source-type-guard", i, "evaluate", "json", {"module": mod, "source_type": st}, exp))
    return out


def rand_label(r: random.Random) -> str:
    num = pick(r, "1", "61", "1400Z-2", "45Q", "7701", "ⅻ", "١٢", "a_b", rand_str(r, 4))
    dash = pick(r, "-", "–", "—", " ")
    topic = pick(r, "Tax imposed", "Definitions", "Gross income defined]", "Credit] ]", rand_str(r, 12))
    label = f"{r.choice(WS)}§{r.choice(WS)}{num}{r.choice(WS)}{dash}{r.choice(WS)}{topic}{r.choice(WS)}"
    roll = r.random()
    if roll < 0.15:
        label = pick(r, "[Repealed]", "Renumbered", "[Reserved]") + " " + label
    elif roll < 0.25:
        label = label.replace("§", "")
    elif roll < 0.35:
        label = rand_str(r, 20)
    elif roll < 0.45:
        label = f"26 U.S. Code {label}\n{rand_str(r, 5)}"
    return label


def gen_clean(r: random.Random) -> list[dict]:
    return [
        case(AREA, "clean-section-label", i, "derive", "json", {"label": (lbl := rand_label(r))},
             list(ged._clean_section_label(lbl)))
        for i in range(N)
    ]


def rand_item(r: random.Random) -> dict:
    st = r.choice(TYPES + ["other"])
    item = {"source_type": st, "title": rand_str(r, 20)}
    if st == "irc":
        item.update(section_num=rand_str(r, 4), topic=rand_str(r, 10))
    return item


def gen_expected(r: random.Random) -> list[dict]:
    return [
        case(AREA, "expected-output", i, "derive", "bytes", {"item": (it := rand_item(r))},
             ged.make_expected_output(it))
        for i in range(N)
    ]


def rand_citation(r: random.Random) -> dict:
    c = {}
    for k in ("source_ref", "section_title", "content"):
        roll = r.random()
        if roll < 0.6:
            c[k] = r.choice(WS) + rand_str(r, 10) + r.choice(WS)
        elif roll < 0.7:
            c[k] = None
        elif roll < 0.8:
            c[k] = r.choice(["", 0, 12])
    if r.random() < 0.3:
        c["chunk_id"] = rand_str(r, 6)
    return c


def gen_citations(r: random.Random) -> list[dict]:
    out = []
    for i in range(N):
        cits = [rand_citation(r) for _ in range(r.randint(0, 4))]
        out.append(case(AREA, "citations-to-context", i, "derive", "json", {"citations": cits},
                        ged._citations_to_context(cits)))
    return out


def rand_event_line(r: random.Random) -> str:
    roll = r.random()
    if roll < 0.45:
        ev = {"type": "token", "content": rand_str(r, 8)}
        if r.random() < 0.05:
            del ev["content"]
    elif roll < 0.6:
        ev = {"type": "done", "citations": [rand_citation(r) for _ in range(r.randint(0, 3))]}
    elif roll < 0.7:
        ev = {"type": pick(r, "status", "start", None), "content": rand_str(r, 5)}
    else:
        return pick(r, ": keep-alive", "event: token", "data:", "data:   ", "data: {not json",
                    "id: 7", "", " data: {}", "retry: 10", rand_str(r, 10))
    if r.random() < 0.01:
        return "data: " + json.dumps(pick(r, 5, "x", [1]))  # not an object: Python's .get raises
    return pick(r, "data: ", "data:", "data:  ") + json.dumps(ev, ensure_ascii=r.random() < 0.5)


def split_chunks(r: random.Random, text: str) -> list[str]:
    chunks, i = [], 0
    while i < len(text):
        n = r.randint(1, 40)
        chunks.append(text[i : i + n])
        i += n
    return chunks


async def stream_rag(chunks: list[str], status: int) -> dict:
    async def body():
        for ch in chunks:
            yield ch.encode()

    transport = httpx.MockTransport(lambda req: httpx.Response(status, content=body()))
    with contextlib.redirect_stdout(io.StringIO()):  # the [WARN] line
        async with httpx.AsyncClient(transport=transport) as client:
            return await ged.call_rag_api("q", client)


def gen_sse(r: random.Random) -> list[dict]:
    out = []
    for i in range(N):
        lines = [rand_event_line(r) for _ in range(r.randint(0, 12))]
        text = "".join(ln + pick(r, "\n", "\r\n", "\r", "\n\n", " ") for ln in lines)
        chunks = split_chunks(r, text)
        status = 200 if r.random() < 0.9 else pick(r, 404, 500, 429)
        exp = asyncio.run(stream_rag(chunks, status))
        out.append(case(AREA, "sse-stream", i, "stream", "json", {"chunks": chunks, "status": status}, exp))
    return out


def gen_csv(r: random.Random) -> list[dict]:
    out = []
    cell = lambda: pick(r, rand_str(r, 6), "a,b", 'say "hi"', "line1\nline2", "x\r\ny", "", " sp ")  # noqa: E731
    for i in range(N):
        width = r.randint(1, 4)
        header = [rand_str(r, 5) or f"h{j}" for j in range(width)]
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator=pick(r, "\r\n", "\n"),
                       quoting=pick(r, csv.QUOTE_MINIMAL, csv.QUOTE_ALL, csv.QUOTE_NONNUMERIC))
        w.writerow(header)
        for _ in range(r.randint(0, 5)):
            w.writerow([cell() for _ in range(r.randint(1, width))])
            if r.random() < 0.1:
                buf.write("\n")  # a blank line: DictReader skips it
        text = buf.getvalue()
        if r.random() < 0.3:
            text = text.rstrip("\r\n")  # no final line terminator
        out.append(case(AREA, "csv", i, "decode", "json", {"text": text}, list(csv.DictReader(io.StringIO(text)))))
    return out


def gen_doc_context(r: random.Random) -> list[dict]:
    out = []
    for i in range(N):
        chunks = [
            {"id": str(j), "chunk_index": str(j * pick(r, 1, 2)),
             "content": r.choice(WS) + "x" * r.choice([0, 5, 900, 1500, 1999, 2000]) + rand_str(r, 4) + r.choice(WS)}
            for j in range(r.randint(0, bgd.MAX_CHUNKS_PER_DOC))
        ]
        ctx, included = bgd.build_doc_context(chunks)
        out.append(case(AREA, "build-doc-context", i, "derive", "json", {"chunks": chunks},
                        {"context": ctx, "included": [c["id"] for c in included]}))
    return out


def rand_result(r: random.Random) -> dict:
    scores = [
        {"criterion": pick(r, "faithfulness", "answer_relevancy", "TaxAccuracy", rand_str(r, 8)),
         "score": pick(r, r.random(), 0.0625, 0.5, 1.0, r.randint(0, 1000) / 1000), "passed": r.random() < 0.5}
        for _ in range(r.randint(0, 3))
    ]
    meta = {}
    if r.random() < 0.85:
        meta["source_type"] = pick(r, *TYPES, rand_str(r, 6))
    return {
        "scores": scores,
        "overall_score": None if r.random() < 0.15 else pick(r, r.random(), 0.0625, 0.0005, 1.0),
        "overall_passed": r.random() < 0.5,
        "metadata": meta,
    }


def gen_summary(r: random.Random) -> list[dict]:
    out = []
    for i in range(N):
        mod = pick(r, *MODULES)
        results = [rand_result(r) for _ in range(r.randint(0, 6))]
        label = pick(r, "RAGAS", "DeepEval")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            MODULES[mod].print_summary([EvalResult.from_dict(d) for d in results], label)
        out.append(case(AREA, "print-summary", i, "encode", "bytes",
                        {"module": mod, "label": label, "results": results}, buf.getvalue()))
    return out


def main() -> None:
    run({"source-type-guard": gen_guard, "clean-section-label": gen_clean, "expected-output": gen_expected,
         "citations-to-context": gen_citations, "sse-stream": gen_sse, "csv": gen_csv,
         "build-doc-context": gen_doc_context, "print-summary": gen_summary}, OUT, AREA)


if __name__ == "__main__":
    main()
