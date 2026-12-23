// TS-only: multimodal user content becomes Anthropic image / document blocks (validated before
// any request), and reasoningEffort maps to extended thinking: fixed budgets on older models,
// adaptive + effort on newer (and unknown future) ones, nothing on models without thinking.
import { InvalidContentPartError, LLMConfig, type ReasoningEffort } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider,
  applyReasoningEffort,
  lacksThinking,
  THINKING_BUDGETS,
  usesThinkingBudget,
} from "../../src/index.js";

const effort = fc.constantFrom<ReasoningEffort>("minimal", "low", "medium", "high");
const fakeResponse = {
  id: "msg_1",
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 1, output_tokens: 1 },
  stop_reason: "end_turn",
};

function provider() {
  const p = new AnthropicProvider({ apiKey: "test-key" });
  const create = vi.fn().mockResolvedValue(fakeResponse);
  p.client.messages.create = create as never;
  const sent = (i = 0) => create.mock.calls[i]?.[0] as Record<string, unknown>;
  return { p, sent, create };
}

const date = fc.integer({ min: 20240101, max: 20291231 }).map(String);
const budgetModel = fc.oneof(
  fc.constantFrom("claude-3-7-sonnet", "claude-3.7-sonnet", "claude-3-7-sonnet-latest"),
  date.map((d) => `claude-3-7-sonnet-${d}`),
  fc
    .tuple(
      fc.constantFrom("opus", "sonnet", "haiku"),
      fc.constantFrom("", "-0", "-1", "-5"),
      fc.option(date, { nil: null }),
    )
    .map(([fam, v, d]) => `claude-${fam}-4${v}${d ? `-${d}` : ""}`),
);
const adaptiveModel = fc.oneof(
  fc.constantFrom("claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-5-5"),
  fc
    .tuple(
      fc.constantFrom("opus", "sonnet", "haiku", "fable", "nova"),
      fc.integer({ min: 5, max: 9 }),
      fc.integer({ min: 0, max: 9 }),
    )
    .map(([fam, major, minor]) => `claude-${fam}-${major}-${minor}`),
  fc.constantFrom("claude-sonnet-4-2", "claude-opus-4-6-20260101"),
);
const noThinkingModel = fc.oneof(
  fc.constantFrom(
    "claude-3-5-sonnet-latest",
    "claude-3-5-haiku-20241022",
    "claude-3-haiku-20240307",
    "claude-3-opus-20240229",
    "claude-3.5-sonnet",
    "claude-2.1",
    "claude-2",
    "claude-instant-1.2",
  ),
);

describe("multimodal user content", () => {
  it("maps image and file parts; string and text-block content is unchanged", async () => {
    const { p, sent } = provider();
    await p.acomplete(
      [
        { role: "user", content: "plain" },
        { role: "assistant", content: [{ type: "text", text: "a" }] as never },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "text", text: "  " },
            { type: "image", url: "https://x.test/a.png" },
            { type: "file", data: "JVBERi0x", media_type: "application/pdf", filename: "a.pdf" },
          ] as never,
        },
      ],
      new LLMConfig({ model: "claude-sonnet-4-5", maxTokens: 64 }),
    );
    expect(sent().messages).toEqual([
      { role: "user", content: "plain" },
      { role: "assistant", content: [{ type: "text", text: "a" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", source: { type: "url", url: "https://x.test/a.png" } },
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x" },
            title: "a.pdf",
          },
        ],
      },
    ]);
    expect(sent()).not.toHaveProperty("thinking");
  });

  it("a tool result after a part-list user message is appended to its blocks", () => {
    const [, out] = new AnthropicProvider({ apiKey: "k" }).splitMessages([
      {
        role: "user",
        content: [{ type: "image", data: "AAAA", media_type: "image/png" }] as never,
      },
      { role: "tool", tool_call_id: "t", content: "r" },
    ]);
    expect(out).toEqual([
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          { type: "tool_result", tool_use_id: "t", content: "r" },
        ],
      },
    ]);
  });

  it("bad parts and media off a user message throw InvalidContentPartError before any request", async () => {
    const cases: [string, unknown[]][] = [
      ["user", [{ type: "image", url: "javascript:alert(1)" }]],
      ["user", [{ type: "file", data: "AAAA", media_type: "text/plain" }]],
      ["system", [{ type: "image", data: "AAAA", media_type: "image/png" }]],
      ["assistant", [{ type: "image", data: "AAAA", media_type: "image/png" }]],
      ["tool", [{ type: "file", data: "AAAA", media_type: "application/pdf" }]],
    ];
    for (const [role, content] of cases) {
      const { p, create } = provider();
      const msgs = [{ role, content, tool_call_id: "t" }] as never;
      const config = new LLMConfig({ model: "claude-sonnet-4-5" });
      await expect(p.acomplete(msgs, config)).rejects.toBeInstanceOf(InvalidContentPartError);
      await expect(
        (async () => {
          for await (const _ of p.astream(msgs, config)) void _;
        })(),
      ).rejects.toBeInstanceOf(InvalidContentPartError);
      expect(create).not.toHaveBeenCalled();
    }
  });
});

describe("model detection", () => {
  it("budget, adaptive and no-thinking ids are told apart, future ids default to adaptive", () => {
    fc.assert(
      fc.property(budgetModel, (m) => {
        expect(usesThinkingBudget(m)).toBe(true);
        expect(lacksThinking(m)).toBe(false);
      }),
    );
    fc.assert(
      fc.property(adaptiveModel, (m) => {
        expect(usesThinkingBudget(m)).toBe(false);
        expect(lacksThinking(m)).toBe(false);
      }),
    );
    fc.assert(
      fc.property(noThinkingModel, (m) => {
        expect(lacksThinking(m)).toBe(true);
        expect(usesThinkingBudget(m)).toBe(false);
      }),
    );
  });
});

describe("reasoningEffort", () => {
  it("budget models get budget_tokens below max_tokens, capped at the output ceiling, no sampling params", () => {
    fc.assert(
      fc.property(
        effort,
        budgetModel,
        fc.integer({ min: 1, max: 128_000 }),
        (e, model, maxTokens) => {
          const kw: Record<string, unknown> = {
            model,
            max_tokens: maxTokens,
            temperature: 0.7,
            top_p: 0.9,
            messages: [{ role: "user", content: "q" }],
          };
          applyReasoningEffort(kw, e);
          const budget = THINKING_BUDGETS[e];
          const ceiling = /^claude-opus-4(-[01])?(-\d{8})?$/.test(model) ? 32_000 : 64_000;
          expect(kw.thinking).toEqual({ type: "enabled", budget_tokens: budget });
          expect(kw.max_tokens).toBeGreaterThan(budget);
          expect(kw.max_tokens).toBe(
            maxTokens > budget ? maxTokens : Math.min(budget + maxTokens, ceiling),
          );
          expect(kw).not.toHaveProperty("temperature");
          expect(kw).not.toHaveProperty("top_p");
          expect(kw).not.toHaveProperty("output_config");
        },
      ),
    );
  });

  it("adaptive models get adaptive thinking with output_config.effort; max_tokens untouched", () => {
    fc.assert(
      fc.property(effort, adaptiveModel, fc.integer({ min: 1, max: 64_000 }), (e, model, mt) => {
        const kw: Record<string, unknown> = { model, max_tokens: mt, temperature: 1, messages: [] };
        applyReasoningEffort(kw, e);
        expect(kw.thinking).toEqual({ type: "adaptive" });
        expect(kw.output_config).toEqual({ effort: e === "minimal" ? "low" : e });
        expect(kw.max_tokens).toBe(mt);
        expect(kw).not.toHaveProperty("temperature");
      }),
    );
  });

  it("is skipped (kwargs untouched) for null, no-thinking models, a forced tool, or a budget model mid tool loop", () => {
    fc.assert(
      fc.property(
        effort,
        noThinkingModel,
        budgetModel,
        adaptiveModel,
        (e, none, budget, adaptive) => {
          const base = { max_tokens: 100, temperature: 0.5, messages: [] as unknown[] };
          const loop = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t" }] }];
          const cases: [Record<string, unknown>, ReasoningEffort | null][] = [
            [{ ...base, model: budget }, null],
            [{ ...base, model: none }, e],
            [{ ...base, model: budget, tool_choice: { type: "tool", name: "x" } }, e],
            [{ ...base, model: adaptive, tool_choice: { type: "any" } }, e],
            [{ ...base, model: budget, messages: loop }, e],
          ];
          for (const [kw, eff] of cases) {
            const before = structuredClone(kw);
            applyReasoningEffort(kw, eff);
            expect(kw).toEqual(before);
          }
        },
      ),
      { numRuns: 4 }, // the skip cases log a warning per run
    );
  });

  it("an adaptive model mid tool loop and an auto tool_choice still think", () => {
    const kw: Record<string, unknown> = {
      model: "claude-opus-4-6",
      max_tokens: 10,
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t" }] }],
    };
    applyReasoningEffort(kw, "high");
    expect(kw.thinking).toEqual({ type: "adaptive" });
  });

  it("reaches the request through LLMConfig, and an outputSchema (forced tool) drops it", async () => {
    const { p, sent } = provider();
    await p.acomplete(
      [{ role: "user", content: "q" }],
      new LLMConfig({
        model: "claude-sonnet-4-5",
        maxTokens: 64,
        reasoningEffort: "high",
        temperature: 0.3,
      }),
    );
    expect(sent().thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
    expect(sent().max_tokens).toBe(16384 + 64);
    expect(sent()).not.toHaveProperty("temperature");

    const schema = {
      type: "json_schema",
      json_schema: { name: "S", schema: { type: "object", properties: {} } },
    };
    await p.acomplete(
      [{ role: "user", content: "q" }],
      new LLMConfig({ model: "claude-opus-4-6", reasoningEffort: "high", responseFormat: schema }),
    );
    expect(sent(1)).not.toHaveProperty("thinking");
    expect((sent(1).tool_choice as Record<string, unknown>).type).toBe("tool");
  });
});
