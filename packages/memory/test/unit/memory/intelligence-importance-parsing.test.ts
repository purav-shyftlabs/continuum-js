// Ported from tests/unit/memory/test_intelligence_importance_parsing.py @ continuum 2.1.0 (fa2f7de)
// A reply is read only when exactly one label appears as a whole word; otherwise the memory is
// stored without an importance score and a WARNING says so. Each Python case runs as written and
// over generated variants (case, punctuation and markdown around the label).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runs } from "../client-helpers.js";
import { fakeLlm, intelClient, intelWarnings, recordWrites } from "./intelligence-helpers.js";

const SCORES: Record<string, number> = {
  trivial: 0.1,
  low: 0.25,
  medium: 0.5,
  high: 0.8,
  critical: 0.95,
};
const LABELS = Object.keys(SCORES);
// Text that is not a word character on either side of a label.
const nonWord = fc.string({ unit: fc.constantFrom(" ", "*", ".", "-", "\n", "!", ":", " ") });
const casing = (s: string) => fc.constantFrom(s, s.toUpperCase(), s[0]?.toUpperCase() + s.slice(1));
const score = (reply: string | null) => intelClient()._scoreImportance("text", fakeLlm(reply));

/** The Python reply as written, then generated replies of the same shape. */
async function holds(
  reply: string | null,
  variants: fc.Arbitrary<string | null>,
  expected: number | null,
) {
  expect(await score(reply)).toBe(expected);
  await fc.assert(
    fc.asyncProperty(variants, async (r) => {
      expect(await score(r)).toBe(expected);
    }),
    runs,
  );
}

const twoLabels = fc
  .tuple(fc.constantFrom(...LABELS), fc.constantFrom(...LABELS), nonWord)
  .filter(([a, b]) => a !== b)
  .map(([a, b, sep]) => `not ${a},${sep} just ${b}`);

const wrapped = (label: string, tail: fc.Arbitrary<string> = nonWord) =>
  fc.tuple(nonWord, casing(label), tail).map(([a, l, b]) => a + l + b);

describe("TestTheLabelIsRead", () => {
  const cases: [string, string, string][] = [
    ["high", "high", "test_one_whole_label[high-0.8]"],
    ["Critical", "critical", "test_one_whole_label[Critical-0.95]"],
    ["**critical**", "critical", "test_one_whole_label[**critical**-0.95]"],
    ["Trivial.", "trivial", "test_one_whole_label[Trivial.-0.1]"],
    ["low", "low", "test_one_whole_label[low-0.25]"],
    [
      "medium - useful context about their tools",
      "medium",
      "test_one_whole_label[medium - useful context about their tools-0.5]",
    ],
  ];
  for (const [reply, label, name] of cases) {
    it(name, async () => {
      const tail = fc.constantFrom(" - useful context about their tools", "", ".", "**");
      await holds(reply, wrapped(label, tail), SCORES[label] as number);
    });
  }
});

describe("TestAnUnreadableReplyIsUnscored", () => {
  // Two different labels, a label glued to a word character, or no label at all.
  const glued = fc
    .tuple(fc.constantFrom(...LABELS), fc.constantFrom("ly", "est", "_x", "é", "1", "中"))
    .map(([l, s]) => `${l}${s} relevant`);
  const none = fc.constantFrom("important", "", "unclear", "n/a");
  const unreadable = fc.oneof(twoLabels, glued, none, fc.constant(null));
  for (const reply of [
    "not high, just medium",
    "low or medium",
    "highly relevant",
    "important",
    "",
    null,
  ]) {
    it(`test_no_score[${reply === null ? "None" : reply}]`, async () => {
      await holds(reply, unreadable, null);
    });
  }

  it("test_a_failed_call_is_no_score", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), async (message) => {
        const llm = fakeLlm(null, new Error(message));
        expect(await intelClient()._scoreImportance("text", llm)).toBeNull();
      }),
      runs,
    );
  });
});

describe("TestAddStoresOnlyARealScore", () => {
  async function add(reply: string | null, raises?: Error) {
    const writes = recordWrites();
    const warnings = intelWarnings();
    const client = intelClient({ enable_entity_memory: false, enable_user_profiles: false });
    client._getLlm = () => fakeLlm(reply, raises);
    await client.add("I was promoted to VP.", { userId: "u1" });
    return { metadata: writes[0]?.options.metadata as Record<string, unknown>, warnings };
  }

  it("test_a_scored_memory_carries_its_importance", async () => {
    await fc.assert(
      fc.asyncProperty(wrapped("high"), async (reply) => {
        const { metadata, warnings } = await add(reply);
        expect(metadata.importance).toBe(0.8);
        expect(warnings()).toEqual([]);
      }),
      runs,
    );
  });

  const unscored: [string, fc.Arbitrary<[string | null, Error | undefined]>][] = [
    ["call-fails", fc.string().map((m) => [null, new Error(m)])],
    ["empty", fc.constantFrom<[string | null, undefined]>(["", undefined], [null, undefined])],
    ["ambiguous", twoLabels.map((r) => [r, undefined])],
  ];
  for (const [id, inputs] of unscored) {
    it(`test_an_unscored_memory_has_no_importance_and_is_reported[${id}]`, async () => {
      await fc.assert(
        fc.asyncProperty(inputs, async ([reply, raises]) => {
          const { metadata, warnings } = await add(reply, raises);
          expect("importance" in metadata).toBe(false);
          expect(warnings().some((m) => m.includes("unscored"))).toBe(true);
        }),
        { numRuns: 10 },
      );
    });
  }
});
