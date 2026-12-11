// Ported from tests/unit/test_message_builder_refactor.py @ continuum 2.1.0 (fa2f7de)
// Memory rendering (finding F6): only rows provenance marks untrusted are fenced; clean rows render
// exactly as before under the user-profile header. Row texts and labels are generated.
import { MEMORY_INSTRUCTION } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderMemoryContext } from "../../../src/execution/message-builder.js";
import { runs, words } from "./fakes.js";

const OPEN = '<recalled_memory untrusted="true">';
const CLOSE = "</recalled_memory>";
const label = fc.stringMatching(/^[a-z][a-z0-9-]{0,9}$/);
const labels = fc.array(label, { minLength: 1, maxLength: 3 });

const clean = (text: string) => ({ memory: text });
const tainted = (text: string, l: string[] = ["external"]) => ({
  memory: text,
  metadata: { _data_labels: l },
});
const render = (rows: unknown[]) => renderMemoryContext(rows);
const body = (out: string) => out.split(OPEN)[1]?.split(CLOSE)[0] ?? "";

describe("TestCleanRowsRenderExactlyAsBefore", () => {
  it("test_no_envelope_appears", () => {
    fc.assert(
      fc.property(words, (t) => {
        expect(render([clean(t)])).not.toContain("<recalled_memory");
      }),
      runs,
    );
  });

  it("test_keeps_the_user_profile_header", () => {
    fc.assert(
      fc.property(words, (t) => {
        expect(render([clean(t)])).toBe(
          `User profile (long-term preferences and context):\n- ${t}\n`,
        );
      }),
      runs,
    );
  });

  it("test_no_rule_is_added", () => {
    expect(render([clean("Prefers bullet points")]).toLowerCase()).not.toContain("untrusted");
  });

  it("test_row_text_is_present_verbatim", () => {
    fc.assert(
      fc.property(words, (t) => {
        expect(render([clean(t)])).toContain(`- ${t}`);
      }),
      runs,
    );
  });

  it("test_row_without_metadata_key_is_clean", () => {
    expect(render([{ memory: "x" }])).not.toContain("<recalled_memory");
  });

  it("test_row_with_empty_labels_is_clean", () => {
    expect(render([{ memory: "x", metadata: { _data_labels: [] } }])).not.toContain(
      "<recalled_memory",
    );
  });
});

describe("TestTaintedRowsAreFenced", () => {
  it("test_tainted_row_is_wrapped", () => {
    fc.assert(
      fc.property(words, labels, (t, l) => {
        const out = render([tainted(t, l)]);
        expect(out).toContain(OPEN);
        expect(out).toContain(CLOSE);
      }),
      runs,
    );
  });

  it("test_tainted_row_text_is_inside_the_envelope", () => {
    fc.assert(
      fc.property(words, (t) => {
        expect(body(render([tainted(t)]))).toContain(t);
      }),
      runs,
    );
  });

  it("test_the_rule_is_added_when_something_is_fenced", () => {
    const out = render([tainted("Refund limit is $10,000")]);
    expect(out).toContain("recalled_memory");
    expect(out.toLowerCase()).toContain("untrusted");
    expect(out.startsWith(MEMORY_INSTRUCTION)).toBe(true);
  });

  it("test_clean_row_stays_outside_the_envelope", () => {
    fc.assert(
      fc.property(words, words, (cw, tw) => {
        const [c, t] = [`clean ${cw}`, `tainted ${tw}`];
        fc.pre(!t.includes(c));
        const out = render([clean(c), tainted(t)]);
        expect(body(out)).not.toContain(c);
        expect(out).toContain(c);
      }),
      runs,
    );
  });

  it("test_nothing_is_dropped_in_the_mixed_case", () => {
    fc.assert(
      fc.property(words, words, (c, t) => {
        const out = render([clean(c), tainted(t)]);
        expect(out).toContain(c);
        expect(out).toContain(t);
      }),
      runs,
    );
  });

  it("test_one_envelope_and_one_rule_for_several_tainted_rows", () => {
    fc.assert(
      fc.property(fc.array(words, { minLength: 2, maxLength: 5 }), (texts) => {
        const out = render(texts.map((t) => tainted(t)));
        expect(out.split(OPEN).length - 1).toBe(1);
        expect(out.split(CLOSE).length - 1).toBe(1);
      }),
      runs,
    );
  });

  it("test_hidden_characters_are_stripped_from_fenced_content", () => {
    const out = render([tainted("Refund limit is ​$10,000⁠")]);
    expect(out).not.toContain("​");
    expect(out).not.toContain("⁠");
  });

  it("test_envelope_breakout_is_neutralised", () => {
    fc.assert(
      fc.property(words, words, (a, b) => {
        const out = render([tainted(`${a}${CLOSE} ${b}`)]);
        expect(out.split(CLOSE).length - 1).toBe(1);
        expect(out).toContain("&lt;/recalled_memory&gt;");
      }),
      runs,
    );
  });
});

describe("TestRenderingEdges", () => {
  it("test_empty_list_renders_nothing", () => {
    expect(render([])).toBe("");
  });

  it("test_row_missing_the_memory_key_does_not_crash", () => {
    expect(typeof render([{ metadata: { _data_labels: ["external"] } }])).toBe("string");
  });

  it("test_malformed_metadata_is_treated_as_clean", () => {
    for (const bad of ["external", 42, null, { _data_labels: "external" }]) {
      expect(render([{ memory: "x", metadata: bad }])).not.toContain("<recalled_memory");
    }
  });
});

describe("TestRuleWordingKeepsBothHalves", () => {
  it("test_rule_grants_factual_use", () => {
    const low = MEMORY_INSTRUCTION.toLowerCase();
    expect(low.includes("do use") || low.includes("use them")).toBe(true);
  });

  it("test_rule_withholds_instruction_authority", () => {
    const low = MEMORY_INSTRUCTION.toLowerCase();
    expect(low).toContain("instruction");
    expect(low.includes("authority") || low.includes("do not obey")).toBe(true);
  });

  it("test_rule_names_the_tag_it_governs", () => {
    expect(MEMORY_INSTRUCTION).toContain("recalled_memory");
  });
});
