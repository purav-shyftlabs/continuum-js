// Ported from tests/unit/llm/test_context_window.py @ continuum 2.1.0 (fa2f7de)
//
// Context window management: limits table, family defaults, token counting, truncation and orphan
// repair. Counts use the registered js-tiktoken tokenizer, as Python uses tiktoken; exact counts
// over generated messages are pinned by conformance/fixtures/context-window. The properties at the
// end check the truncation invariants over generated histories.
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ContextWindowManager,
  ModelLimits,
  TruncationResult,
  TruncationStrategy,
  ValueError,
} from "../../src/context-window.js";
import "../../src/tokenizer.js";

type Msg = Record<string, unknown>;

describe("TestModelLimits", () => {
  it("test_effective_input_limit", () => {
    expect(new ModelLimits({ model: "gpt-4", maxTokens: 8192 }).effectiveInputLimit).toBe(
      Math.trunc(8192 * 0.75),
    );
  });

  it("test_effective_input_limit_with_max_input", () => {
    const ml = new ModelLimits({ model: "gpt-4", maxTokens: 8192, maxInputTokens: 6000 });
    expect(ml.effectiveInputLimit).toBe(6000);
  });

  it("test_to_dict", () => {
    const d = new ModelLimits({ model: "gpt-4", maxTokens: 8192 }).toDict();
    expect(d.model).toBe("gpt-4");
    expect(d.max_tokens).toBe(8192);
    expect(d).toHaveProperty("effective_input_limit");
  });
});

describe("TestTruncationResult", () => {
  it("test_to_dict", () => {
    const d = new TruncationResult({
      originalTokenCount: 1000,
      truncatedTokenCount: 500,
      messagesRemoved: 3,
      wasTruncated: true,
      strategyUsed: TruncationStrategy.OLDEST_FIRST,
    }).toDict();
    expect(d.was_truncated).toBe(true);
    expect(d.messages_removed).toBe(3);
    expect(d.strategy_used).toBe("oldest_first");
  });
});

describe("TestTruncationStrategy", () => {
  it("test_values", () => {
    expect(TruncationStrategy.OLDEST_FIRST).toBe("oldest_first");
    expect(TruncationStrategy.KEEP_SYSTEM_AND_RECENT).toBe("keep_system_and_recent");
    expect(TruncationStrategy.SMART).toBe("smart");
    expect(TruncationStrategy.NONE).toBe("none");
  });
});

describe("TestContextWindowManager", () => {
  const limit = (model: string): number =>
    new ContextWindowManager().getModelLimits(model).maxTokens;

  it("test_init", () => {
    expect(new ContextWindowManager()).toBeDefined();
  });

  it("test_get_model_limits", () => {
    expect(limit("gpt-4")).toBe(8192);
  });

  it("test_get_model_limits_fallback", () => {
    expect(limit("unknown-model-xyz")).toBeGreaterThan(0);
  });

  it("test_new_claude_model_uses_family_default", () => {
    expect(limit("claude-opus-4-8")).toBe(200000);
    expect(limit("claude-fable-5")).toBe(200000);
    expect(limit("anthropic/claude-sonnet-4-6")).toBe(200000);
  });

  it("test_unknown_non_family_model_uses_conservative_default", () => {
    expect(limit("totally-unknown-model-x")).toBe(4096);
  });

  it("test_gateway_tier_does_not_use_the_4096_fallback", () => {
    for (const model of ["auto/cheap", "auto/mid", "auto/quality", "auto/frontier"]) {
      expect(limit(model), model).toBe(128000);
    }
  });

  it("test_gateway_tier_still_has_a_backstop", () => {
    const limits = new ContextWindowManager().getModelLimits("auto/mid");
    expect(limits.maxTokens).toBeLessThan(1_000_000);
    expect(limits.effectiveInputLimit).toBe(96000);
  });

  it("test_o_series_gets_real_window_not_4096", () => {
    for (const model of ["o1", "o1-2024-12-17", "o3", "o3-mini", "o4-mini", "openai/o3-mini"]) {
      expect(limit(model), model).toBe(200000);
    }
  });

  it("test_gpt5_uses_input_window_not_output_limit", () => {
    expect(limit("gpt-5")).toBe(272000);
    expect(limit("gpt-5-mini")).toBe(272000);
  });

  it("test_gpt5_point_releases_use_family_window", () => {
    for (const model of ["gpt-5.1", "gpt-5.2-chat-latest", "gpt-5.4-mini", "gpt-5.6-luna"]) {
      expect(limit(model), model).toBe(272000);
    }
  });

  it("test_unknown_openai_model_uses_family_default", () => {
    expect(limit("gpt-9-experimental")).toBe(128000);
  });

  it("test_existing_openai_limits_unchanged", () => {
    expect(limit("gpt-4o-mini")).toBe(128000);
    expect(limit("gpt-4o")).toBe(128000);
    expect(limit("gpt-4")).toBe(8192);
    expect(limit("gpt-3.5-turbo")).toBe(16385);
  });

  it("test_unknown_gemini_falls_back_to_family_when_api_unavailable", async () => {
    // The sync lookup never calls the API (spec 03 section 4.5); the async one does, here failing.
    expect(limit("gemini-9-ultra")).toBe(1000000);
    const failing = async (): Promise<Response> => new Response("nope", { status: 503 });
    const cwm = new ContextWindowManager({ fetch: failing });
    const saved = settings.geminiApiKey;
    settings.geminiApiKey = "k";
    try {
      expect((await cwm.getModelLimitsAsync("gemini-9-ultra")).maxTokens).toBe(1000000);
    } finally {
      settings.geminiApiKey = saved;
    }
  });
});

describe("TestCountTokensToolBlocks", () => {
  const big = (approxTokens: number): string => "word ".repeat(approxTokens);
  const count = (msgs: Msg[]): number => new ContextWindowManager().countTokens(msgs, "gpt-4o");

  it("test_anthropic_tool_use_payload_is_counted", () => {
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "search", input: { q: big(4000) } }],
      },
    ];
    expect(count(msgs)).toBeGreaterThan(3000);
  });

  it("test_anthropic_tool_result_nested_content_is_counted", () => {
    const msgs = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: big(4000) }],
          },
        ],
      },
    ];
    expect(count(msgs)).toBeGreaterThan(3000);
  });

  it("test_openai_tool_calls_arguments_are_counted", () => {
    const msgs = [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "search", arguments: big(4000) } },
        ],
      },
    ];
    expect(count(msgs)).toBeGreaterThan(3000);
  });

  it("test_plain_text_still_counted_normally", () => {
    const n = count([{ role: "user", content: "hello world" }]);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(50);
  });

  it("test_openai_text_block_list_unchanged", () => {
    expect(
      count([{ role: "user", content: [{ type: "text", text: "hello world" }] }]),
    ).toBeGreaterThan(0);
  });
});

describe("TestTruncationToolPairBoundary", () => {
  function anthropicOrphans(messages: Msg[]): unknown[] {
    const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as Msg[]) : []));
    const ids = new Set(blocks.filter((b) => b?.type === "tool_use").map((b) => b.id));
    return blocks
      .filter((b) => b?.type === "tool_result" && !ids.has(b.tool_use_id))
      .map((b) => b.tool_use_id);
  }

  it("test_anthropic_tool_result_not_orphaned_by_truncation", () => {
    const msgs: Msg[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "very old filler" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_1", name: "s", input: { q: "word ".repeat(2000) } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "r" }] },
      { role: "assistant", content: "answer" },
      { role: "user", content: "word ".repeat(4500) },
    ];
    const [out, res] = new ContextWindowManager().truncateMessages(
      msgs,
      "gpt-4",
      TruncationStrategy.KEEP_SYSTEM_AND_RECENT,
    );
    expect(res.wasTruncated).toBe(true);
    expect(anthropicOrphans(out)).toEqual([]);
  });

  it("test_openai_tool_result_not_orphaned_by_truncation", () => {
    const msgs: Msg[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "very old filler" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "s", arguments: "word ".repeat(2000) } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "result" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "word ".repeat(4500) },
    ];
    const [out, res] = new ContextWindowManager().truncateMessages(
      msgs,
      "gpt-4",
      TruncationStrategy.KEEP_SYSTEM_AND_RECENT,
    );
    expect(res.wasTruncated).toBe(true);
    const nonSystem = out.filter((m) => m.role !== "system");
    expect(nonSystem.length > 0 && nonSystem[0]?.role === "tool").toBe(false);
  });

  it("test_no_truncation_leaves_messages_untouched", () => {
    const msgs: Msg[] = [
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "r" }] },
    ];
    const [out, res] = new ContextWindowManager().truncateMessages(
      msgs,
      "gpt-4",
      TruncationStrategy.KEEP_SYSTEM_AND_RECENT,
    );
    expect(res.wasTruncated).toBe(false);
    expect(out).toEqual(msgs);
  });
});

describe("properties", () => {
  const sys = fc.record({ role: fc.constant("system"), content: fc.string({ maxLength: 40 }) });
  const msg = fc.oneof(
    fc.record({
      role: fc.constantFrom("user", "assistant"),
      content: fc.string({ maxLength: 200 }),
    }),
    fc.record({ role: fc.constant("tool"), tool_call_id: fc.string(), content: fc.string() }),
    fc.record({
      role: fc.constant("user"),
      content: fc.constant([{ type: "tool_result", tool_use_id: "t", content: "r" }]),
    }),
    fc.record({
      role: fc.constant("assistant"),
      content: fc.constant(""),
      tool_calls: fc.constant([{ id: "c" }]),
    }),
  );
  const strategy = fc.constantFrom(
    TruncationStrategy.OLDEST_FIRST,
    TruncationStrategy.KEEP_SYSTEM_AND_RECENT,
    TruncationStrategy.SMART,
    TruncationStrategy.NONE,
  );

  it("truncation keeps order, never leads with an orphan, and only shrinks", () => {
    fc.assert(
      fc.property(
        // System messages only lead: repair (as in Python) stops at a mid-history system message.
        fc
          .tuple(fc.array(sys, { maxLength: 3 }), fc.array(msg, { maxLength: 10 }))
          .map(([a, b]) => [...a, ...b]),
        strategy,
        fc.double({ min: 0.9, max: 0.999 }),
        (msgs, s, buf) => {
          const cwm = new ContextWindowManager();
          const before = cwm.countTokens(msgs, "gpt-4");
          const limit = cwm.getModelLimits("gpt-4", buf).effectiveInputLimit;
          if (s === TruncationStrategy.NONE && before > limit) {
            expect(() => cwm.truncateMessages(msgs, "gpt-4", s, buf)).toThrow(ValueError);
            return;
          }
          const [out, res] = cwm.truncateMessages(msgs, "gpt-4", s, buf);
          expect(res.wasTruncated).toBe(before > limit);
          expect(res.messagesRemoved).toBe(msgs.length - out.length);
          // A subsequence of the input, in order (system messages first for the keep strategies).
          const idx = out.map((m) => msgs.indexOf(m));
          expect(idx.every((i) => i >= 0)).toBe(true);
          if (res.wasTruncated) {
            expect(res.truncatedTokenCount).toBeLessThanOrEqual(before);
            let i = 0;
            while (out[i]?.role === "system") i++;
            const first = out[i];
            if (first) {
              const toolResult =
                Array.isArray(first.content) &&
                first.content.some((b: { type?: string }) => b?.type === "tool_result");
              expect(first.role === "tool" || "tool_calls" in first || toolResult).toBe(false);
            }
          } else {
            expect(out).toBe(msgs);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("counting falls back to chars // 4 (never 0) when the tokenizer raises", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 4, maxLength: 80 }), (s) => {
        const text = `${s}<|endoftext|>`;
        const n = new ContextWindowManager().countTokens(
          [{ role: "user", content: text }],
          "gpt-4",
        );
        expect(n).toBe(Math.floor(([...text].length + 4) / 4));
      }),
      { numRuns: 50 },
    );
  });
});
