// TS-only: the memory-lean tokenizer (rank tables loaded per encoding and released once parsed, ranks
// kept in a compact BpeTable) gives exactly what stock js-tiktoken gives: the same ranks, the same
// token ids for generated text, and the same decoded text for generated token ids.
import fc from "fast-check";
import { Tiktoken, type TiktokenBPE } from "js-tiktoken/lite";
import cl100kBase from "js-tiktoken/ranks/cl100k_base";
import gpt2 from "js-tiktoken/ranks/gpt2";
import o200kBase from "js-tiktoken/ranks/o200k_base";
import p50kBase from "js-tiktoken/ranks/p50k_base";
import p50kEdit from "js-tiktoken/ranks/p50k_edit";
import r50kBase from "js-tiktoken/ranks/r50k_base";
import { describe, expect, it } from "vitest";
import { BpeTable, type LeanTiktoken } from "../../src/bpe-table.js";
import { encodingByName } from "../../src/tokenizer.js";
import { loadRanks } from "../../src/tokenizer-ranks.js";

const STOCK: Record<string, TiktokenBPE> = {
  gpt2,
  r50k_base: r50kBase,
  p50k_base: p50kBase,
  p50k_edit: p50kEdit,
  cl100k_base: cl100kBase,
  o200k_base: o200kBase,
};
// Stock encodings, built on demand (o200k takes seconds) with the lean encoding's split pattern, so
// only the storage and lookup differ.
const stock = new Map<string, Tiktoken>();
const stockFor = (name: string, extra?: Record<string, number>): Tiktoken => {
  const key = extra ? `${name}+` : name;
  let s = stock.get(key);
  if (!s) {
    const patStr = (encodingByName(extra ? "o200k_harmony" : name) as unknown as { patStr: string })
      .patStr;
    s = new Tiktoken({ ...(STOCK[name] as TiktokenBPE), pat_str: patStr }, extra);
    stock.set(key, s);
  }
  return s;
};
const rankMapOf = (t: Tiktoken) => (t as unknown as { rankMap: Map<string, number> }).rankMap;
const specialsOf = (t: Tiktoken) =>
  (t as unknown as { specialTokens: Record<string, number> }).specialTokens;

const text = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.string({ unit: "binary", maxLength: 40 }),
  fc
    .array(
      fc.constantFrom(
        "the",
        " cat",
        "'s",
        "\n",
        "  ",
        "1234",
        "naïve",
        "日本語",
        "🙂",
        "<",
        "|",
        "ſ",
      ),
      { maxLength: 20 },
    )
    .map((p) => p.join("")),
);

describe("lean tokenizer", () => {
  it("loads each rank table on demand, equal to the statically imported one", () => {
    for (const [file, ranks] of Object.entries(STOCK)) expect(loadRanks(file)).toEqual(ranks);
    expect(() => loadRanks("nope")).toThrow(/Unknown rank table/);
  });

  it.each(["gpt2", "cl100k_base"])("%s: the BpeTable holds js-tiktoken's rank map", (name) => {
    const table = new BpeTable((STOCK[name] as TiktokenBPE).bpe_ranks);
    expect(new Map(table.entries())).toEqual(rankMapOf(stockFor(name)));
  });

  it("parses generated rank tables (duplicates, offsets, padding) as js-tiktoken does", () => {
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            offset: fc.nat(5000),
            tokens: fc.array(fc.uint8Array({ minLength: 1, maxLength: 7 }), {
              minLength: 1,
              maxLength: 12,
            }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (lines) => {
          const bpe = lines.map((l) => `! ${l.offset} ${l.tokens.map(b64).join(" ")}`).join("\n");
          const ref = new Tiktoken({ bpe_ranks: bpe, special_tokens: {}, pat_str: "\\S+" });
          const table = new BpeTable(bpe);
          expect(new Map(table.entries())).toEqual(rankMapOf(ref));
          for (const [key, rank] of rankMapOf(ref)) {
            const bytes = Uint8Array.from(key.split(","), Number);
            expect(table.get(bytes)).toBe(rank);
          }
        },
      ),
    );
  });

  it.each(["gpt2", "r50k_base", "p50k_base", "p50k_edit", "cl100k_base", "o200k_base"])(
    "%s: encode and decode match stock js-tiktoken on generated input",
    (name) => {
      const lean = encodingByName(name);
      const ref = stockFor(name);
      const size = rankMapOf(ref).size + Object.keys(specialsOf(ref)).length;
      const specials = Object.keys(specialsOf(ref));
      fc.assert(
        fc.property(
          text,
          fc.array(fc.oneof(fc.nat(size + 5), fc.integer({ min: -3, max: -1 })), { maxLength: 30 }),
          fc.subarray(specials),
          (s, ids, allowed) => {
            expect(lean.encode(s)).toEqual(ref.encode(s));
            expect(lean.decode(lean.encode(s))).toEqual(ref.decode(ref.encode(s)));
            expect(lean.decode(ids)).toEqual(ref.decode(ids));
            const withSpecial = `${s}${allowed[0] ?? ""}${s}`;
            const run = (t: Tiktoken) => {
              try {
                return t.encode(withSpecial, allowed);
              } catch (e) {
                return String(e);
              }
            };
            expect(run(lean)).toEqual(run(ref));
            expect(lean.encode(withSpecial, "all")).toEqual(ref.encode(withSpecial, "all"));
          },
        ),
        { numRuns: 40 },
      );
    },
  );

  it("o200k_harmony shares o200k_base's table and matches stock with the harmony specials", () => {
    const harmony = encodingByName("o200k_harmony") as LeanTiktoken;
    const base = encodingByName("o200k_base") as LeanTiktoken;
    expect(harmony.table).toBe(base.table);
    const ref = stockFor("o200k_base", specialsOf(harmony));
    fc.assert(
      fc.property(text, fc.constantFrom("<|start|>", "<|end|>", "<|reserved_200500|>"), (s, sp) => {
        const t = `${sp}${s}${sp}`;
        expect(harmony.encode(t, "all")).toEqual(ref.encode(t, "all"));
        expect(harmony.decode(harmony.encode(t, "all"))).toEqual(ref.decode(ref.encode(t, "all")));
      }),
      { numRuns: 30 },
    );
  });
});
