// TS-only: invariants of the dataset-script helpers (spec 07 WP9). Byte parity with the Python
// scripts is checked by conformance/runners/ts/eval-scripts.test.ts against generated fixtures.
import { pyStrip } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCsv, parseCsvRows } from "../../../src/scripts-shared/csv.js";
import {
  buildDocContext,
  type ChunkRow,
  MAX_CHUNKS_PER_DOC,
  MAX_DOC_CHARS,
} from "../../../src/scripts-shared/golden.js";
import {
  _citationsToContext,
  callRagApi,
  iterLines,
  parseRagEvents,
} from "../../../src/scripts-shared/rag.js";
import { choice, mulberry32, sample } from "../../../src/scripts-shared/random.js";
import {
  _requireKnownSourceType,
  ALLOWED_SOURCE_TYPES,
} from "../../../src/scripts-shared/source-types.js";
import {
  _CASE_TEMPLATES,
  _cleanSectionLabel,
  _IRC_TEMPLATES,
  _TREASURY_REG_TEMPLATES,
  _TREATY_TEMPLATES,
  fmt,
  makeExpectedOutput,
  makeQuestion,
} from "../../../src/scripts-shared/templates.js";

afterEach(() => vi.restoreAllMocks());

const TYPES = [...ALLOWED_SOURCE_TYPES];
const text = fc.string({ unit: "grapheme", maxLength: 12 });

async function* from<T>(xs: T[]): AsyncGenerator<T> {
  yield* xs;
}
async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}
/** Split s at the given cut points (fractions of its length). */
const chunked = (s: string, cuts: number[]): string[] => {
  const at = [...new Set(cuts.map((c) => Math.floor(c * s.length)))].sort((a, b) => a - b);
  return [0, ...at].map((a, i) => s.slice(a, at[i] ?? s.length)).filter((x) => x);
};
const cuts = fc.array(fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }), {
  maxLength: 6,
});

describe("_requireKnownSourceType", () => {
  it("rejects every string outside the allowlist with Python's ValueError text", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !ALLOWED_SOURCE_TYPES.has(s)),
        (s) => {
          expect(() => _requireKnownSourceType(s)).toThrow(
            expect.objectContaining({
              name: "ValueError",
              message: expect.stringMatching(
                /; expected one of \['appellate', 'fed_claims', 'irc', 'scotus', 'tax_court', 'treasury_reg', 'treaty'\]$/,
              ),
            }),
          );
        },
      ),
    );
  });
});

describe("random", () => {
  it("sample returns k distinct items of the population, reproducibly per seed", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer()), fc.nat(), fc.integer(), (pop, k0, seed) => {
        const k = pop.length ? k0 % (pop.length + 1) : 0;
        const s = sample(mulberry32(seed), pop, k);
        expect(s).toHaveLength(k);
        expect(new Set(s).size).toBe(k);
        for (const x of s) expect(pop).toContain(x);
        expect(sample(mulberry32(seed), pop, k)).toEqual(s);
        if (pop.length) expect(pop).toContain(choice(mulberry32(seed), pop));
      }),
    );
  });
});

describe("parseCsv", () => {
  // An RFC 4180 writer: quote fields holding a comma, quote or line break, doubling quotes.
  const quote = (f: string, all: boolean): string =>
    all || /[",\r\n]/.test(f) ? `"${f.replaceAll('"', '""')}"` : f;
  const field = fc.oneof(text, fc.constantFrom("a,b", 'say "hi"', "x\ny", "x\r\ny", "", " sp "));

  it("round-trips quoted fields with commas, quotes and line breaks", () => {
    fc.assert(
      fc.property(
        fc.array(fc.array(field, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 6 }),
        fc.constantFrom("\n", "\r\n"),
        fc.boolean(),
        (rows, eol, all) => {
          // A lone empty field would be a blank line, which DictReader skips; csv.writer quotes it.
          const line = (r: string[]): string =>
            r.length === 1 && r[0] === "" ? '""' : r.map((f) => quote(f, all)).join(",");
          expect(parseCsvRows(rows.map(line).join(eol) + eol)).toEqual(rows);
        },
      ),
    );
  });

  it("maps rows onto the header; short rows get null, blank lines are skipped", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z]{1,5}$/), { minLength: 1, maxLength: 4 }),
        fc.array(fc.array(fc.stringMatching(/^[a-z0-9]{1,4}$/), { minLength: 1, maxLength: 4 })),
        (header, rows) => {
          const body = rows.map((r) => r.slice(0, header.length).join(",")).join("\n\n");
          const parsed = parseCsv(`${header.join(",")}\n${body}`);
          expect(parsed).toHaveLength(rows.length);
          parsed.forEach((p, i) => {
            const r = rows[i] as string[];
            expect(p).toEqual(Object.fromEntries(header.map((h, j) => [h, r[j] ?? null])));
          });
        },
      ),
    );
  });
});

describe("_cleanSectionLabel", () => {
  it("drops Repealed, Renumbered and [Reserved] labels", () => {
    fc.assert(
      fc.property(
        text,
        fc.constantFrom("Repealed", "Renumbered", "[Reserved]"),
        text,
        (a, kw, b) => {
          expect(_cleanSectionLabel(`§ 1 – ${a}${kw}${b}`)).toEqual(["", "", ""]);
        },
      ),
    );
  });

  it("parses `§ <num> – <topic>]` into number, topic and an IRC title", () => {
    const num = fc.stringMatching(/^[0-9A-Za-z_-]{1,6}$/).filter((n) => !/[-–]$/.test(n));
    const topic = fc.stringMatching(/^[A-Za-z][A-Za-z ,.()]{0,20}[A-Za-z.)]$/);
    fc.assert(
      fc.property(
        num,
        fc.constantFrom("-", "–"),
        topic,
        fc.constantFrom("", "]", " ]]"),
        (n, d, t, tail) => {
          fc.pre(!/Repealed|Renumbered|\[Reserved\]/.test(t));
          expect(_cleanSectionLabel(`§ ${n} ${d} ${t}${tail}`)).toEqual([n, t, `IRC §${n} – ${t}`]);
        },
      ),
    );
  });

  it("returns empty strings without a section sign", () => {
    fc.assert(
      fc.property(
        text.filter((s) => !s.includes("§")),
        (s) => {
          expect(_cleanSectionLabel(s)).toEqual(["", "", ""]);
        },
      ),
    );
  });
});

const item = fc
  .record({
    source_type: fc.constantFrom(...TYPES, "other"),
    title: text,
    section_num: text,
    topic: text,
  })
  .map((i) => i as Record<string, string>);

describe("makeQuestion / makeExpectedOutput", () => {
  const templatesFor = (st: string): readonly string[] =>
    st === "irc"
      ? _IRC_TEMPLATES
      : st === "treasury_reg"
        ? _TREASURY_REG_TEMPLATES
        : st === "treaty"
          ? _TREATY_TEMPLATES
          : _CASE_TEMPLATES;

  it("fills one of the source type's templates, deterministically per seed offset", () => {
    fc.assert(
      fc.property(item, fc.nat(10_000), (it, offset) => {
        const vars = {
          title: it.title ?? "",
          section: it.section_num ?? "",
          topic: (it.topic ?? "").toLowerCase(),
        };
        const q = makeQuestion(it, offset);
        expect(templatesFor(it.source_type ?? "").map((t) => fmt(t, vars))).toContain(q);
        expect(makeQuestion(it, offset)).toBe(q);
      }),
    );
  });

  it("names the title and the source's kind of answer", () => {
    const court: Record<string, string> = {
      tax_court: "US Tax Court",
      appellate: "US Court of Appeals",
      scotus: "US Supreme Court",
      fed_claims: "US Court of Federal Claims",
    };
    fc.assert(
      fc.property(item, (it) => {
        const out = makeExpectedOutput(it);
        const st = it.source_type as string;
        expect(out).toContain(it.title);
        if (st === "irc") expect(out).toMatch(/under this IRC section\.$/);
        else if (st === "treasury_reg") expect(out).toMatch(/Treasury Regulation requirements/);
        else if (st === "treaty")
          expect(out).toMatch(/^This question concerns the .*double taxation relief\.$/s);
        else expect(out).toContain(`the ${court[st] ?? "court"} case ${it.title}.`);
      }),
    );
  });
});

describe("SSE parsing", () => {
  // json.dumps(ensure_ascii=True): no raw U+0085/U+2028 that would split the line.
  const json = (o: unknown): string =>
    JSON.stringify(o).replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  const event = fc.oneof(
    text.map((content) => ({
      kind: "token" as const,
      content,
      line: `data: ${json({ type: "token", content })}`,
    })),
    fc.array(fc.record({ source_ref: text }), { maxLength: 2 }).map((citations) => ({
      kind: "done" as const,
      citations,
      line: `data:${json({ type: "done", citations })}`,
    })),
    fc
      .constantFrom(
        ": ping",
        "event: token",
        "data:",
        "data: {oops",
        "id: 1",
        "",
        " data: {}",
        "retry: 5",
      )
      .map((line) => ({ kind: "junk" as const, line })),
  );

  it("collects token events and the last done event's citations over any chunking", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(event, { maxLength: 10 }),
        fc.constantFrom("\n", "\r\n", "\r"),
        cuts,
        async (events, eol, cs) => {
          const stream = events.map((e) => e.line + eol).join("");
          const res = await parseRagEvents(iterLines(from(chunked(stream, cs))));
          const tokens = events.flatMap((e) => (e.kind === "token" ? [e.content] : []));
          const dones = events.flatMap((e) => (e.kind === "done" ? [e.citations] : []));
          expect(res.answer).toBe(tokens.join(""));
          expect(res.citations).toEqual(dones.at(-1) ?? []);
        },
      ),
    );
  });

  it("iterLines yields the same lines however the text is chunked", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: fc.constantFrom("a", "b", "\n", "\r") }),
        cuts,
        async (s, cs) => {
          expect(await collect(iterLines(from(chunked(s, cs))))).toEqual(
            await collect(iterLines(from([s]))),
          );
        },
      ),
    );
  });

  it("callRagApi returns an empty result and warns on an HTTP error or a non-object event", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(400, 404, 429, 500, 503), text, async (status, q) => {
        const fetchFn = async (): Promise<Response> =>
          new Response('data: {"type":"token","content":"x"}\n', { status });
        expect(await callRagApi(q, fetchFn)).toEqual({ answer: "", citations: [] });
        const ok = async (): Promise<Response> =>
          new Response('data: {"type":"token","content":"x"}\ndata: 5\n');
        expect(await callRagApi(q, ok)).toEqual({ answer: "", citations: [] });
      }),
      { numRuns: 20 },
    );
    expect(
      log.mock.calls.every(([m]) => String(m).startsWith("    [WARN] RAG API error for '")),
    ).toBe(true);
  });
});

describe("_citationsToContext", () => {
  it("one stripped `[ref] title\\ncontent` entry per citation, empty ones dropped", () => {
    const cit = fc.record(
      { source_ref: text, section_title: text, content: text },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(fc.array(cit, { maxLength: 5 }), (cits) => {
        const out = _citationsToContext(cits);
        expect(out.length).toBeLessThanOrEqual(cits.length);
        for (const s of out) {
          expect(s).not.toBe("");
          expect(s).toBe(pyStrip(s));
        }
        expect(_citationsToContext([{}])).toEqual(["[]"]);
      }),
    );
  });
});

describe("buildDocContext", () => {
  const chunks = fc
    .array(fc.integer({ min: 0, max: 2200 }), { maxLength: 15 })
    .map((lens) =>
      lens.map(
        (n, i): ChunkRow => ({ id: `c${i}`, chunk_index: String(i), content: "y".repeat(n) }),
      ),
    );

  it("keeps at most MAX_CHUNKS_PER_DOC chunks in chunk order and MAX_DOC_CHARS characters", () => {
    fc.assert(
      fc.property(chunks, fc.integer(), (cs, seed) => {
        const [ctx, included] = buildDocContext(cs, mulberry32(seed));
        expect(included.length).toBeLessThanOrEqual(MAX_CHUNKS_PER_DOC);
        const labels = included.map((c) => `[CHUNK ${c.chunk_index}]\n${c.content}`);
        expect(ctx).toBe(labels.join("\n\n"));
        expect(labels.join("").length).toBeLessThanOrEqual(MAX_DOC_CHARS);
        const idx = included.map((c) => Number(c.chunk_index));
        expect(idx).toEqual([...idx].sort((a, b) => a - b));
        if (cs.length <= MAX_CHUNKS_PER_DOC) expect(cs.slice(0, included.length)).toEqual(included);
      }),
    );
  });
});
