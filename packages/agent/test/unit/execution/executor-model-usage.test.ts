// Ported from tests/unit/agent/test_executor_model_usage.py @ continuum 2.1.0 (fa2f7de)
// Per-resolved-model usage attribution: every LLM call's tokens are keyed on `response.model` (the
// id the provider/gateway served), falling back to the configured model. Models and token counts
// are generated; the real Executor runs against a scripted LLM.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Executor, Handoff, RunState, TokenUsage } from "../../../src/index.js";
import {
  agent,
  ctx,
  FakeToolCall,
  modelId,
  resp,
  runLoop,
  runs,
  scriptedLlm,
  stateWith,
  stubHandoff,
  tokens,
} from "./executor-fakes.js";

const entry = (p: number, c: number) => ({
  prompt_tokens: p,
  completion_tokens: c,
  total_tokens: p + c,
});
// A "think" call is handled inline (no ToolHandler needed) and forces a second turn.
const think = (model: string, p: number, c: number) =>
  resp("", {
    toolCalls: [new FakeToolCall("tc-think", "think", '{"thought": "hmm"}')],
    model,
    prompt: p,
    completion: c,
  });

describe("TestPerModelAttribution", () => {
  it("test_two_turn_run_attributes_per_resolved_model", async () => {
    const two = fc.uniqueArray(modelId, { minLength: 2, maxLength: 2 });
    await fc.assert(
      fc.asyncProperty(two, tokens, tokens, tokens, tokens, async ([m1, m2], p1, c1, p2, c2) => {
        const llm = scriptedLlm(
          think(m1 as string, p1, c1),
          resp("done", { model: m2 as string, prompt: p2, completion: c2 }),
        );
        const response = await runLoop(llm, agent());
        expect(response.usage.modelUsage).toEqual({
          [m1 as string]: entry(p1, c1),
          [m2 as string]: entry(p2, c2),
        });
        // Top-level totals still equal the sum of the per-model breakdown.
        expect(response.usage.promptTokens).toBe(p1 + p2);
        expect(response.usage.completionTokens).toBe(c1 + c2);
        expect(response.usage.totalTokens).toBe(p1 + c1 + p2 + c2);
      }),
      runs,
    );
  });

  it("test_same_resolved_model_sums_into_one_entry", async () => {
    await fc.assert(
      fc.asyncProperty(modelId, tokens, tokens, tokens, tokens, async (m, p1, c1, p2, c2) => {
        const llm = scriptedLlm(
          think(m, p1, c1),
          resp("done", { model: m, prompt: p2, completion: c2 }),
        );
        const response = await runLoop(llm, agent());
        expect(response.usage.modelUsage).toEqual({ [m]: entry(p1 + p2, c1 + c2) });
        expect(response.usage.totalTokens).toBe(p1 + c1 + p2 + c2);
      }),
      runs,
    );
  });

  it("test_missing_response_model_falls_back_to_configured_model", async () => {
    await fc.assert(
      fc.asyncProperty(modelId, tokens, tokens, async (configured, p, c) => {
        const llm = scriptedLlm(resp("done", { model: "", prompt: p, completion: c }));
        const response = await runLoop(llm, agent({ model: configured }));
        expect(response.usage.modelUsage).toEqual({ [configured]: entry(p, c) });
      }),
      runs,
    );
  });

  it("test_reasoning_pass_usage_is_attributed", async () => {
    const two = fc.uniqueArray(modelId, { minLength: 2, maxLength: 2 });
    await fc.assert(
      fc.asyncProperty(two, tokens, tokens, tokens, tokens, async ([m1, m2], p1, c1, p2, c2) => {
        const llm = scriptedLlm(
          resp("thinking...", { model: m1 as string, prompt: p1, completion: c1 }),
          resp("done", { model: m2 as string, prompt: p2, completion: c2 }),
        );
        const response = await runLoop(llm, agent({}, { reasoningMode: true }));
        expect(response.usage.modelUsage).toEqual({
          [m1 as string]: entry(p1, c1),
          [m2 as string]: entry(p2, c2),
        });
        expect(response.usage.totalTokens).toBe(p1 + c1 + p2 + c2);
      }),
      runs,
    );
  });

  it("test_react_loop_attributes_resolved_model", async () => {
    await fc.assert(
      fc.asyncProperty(modelId, tokens, tokens, async (m, p, c) => {
        const llm = scriptedLlm(
          resp("Action: Final Answer\nFinal Answer: ok", { model: m, prompt: p, completion: c }),
        );
        const ex = new Executor({ llmClient: llm });
        const response = await ex._executeReactLoop(
          agent(),
          [{ role: "user", content: "q" }],
          ctx(),
          stateWith("meter-agent"),
        );
        expect(response.content).toBe("ok");
        expect(response.usage.modelUsage).toEqual({ [m]: entry(p, c) });
      }),
      runs,
    );
  });
});

describe("TestHandoffMerge", () => {
  it("test_child_model_usage_merges_into_parent_totals", async () => {
    const two = fc.uniqueArray(modelId, { minLength: 2, maxLength: 2 });
    await fc.assert(
      fc.asyncProperty(
        two,
        fc.tuple(tokens, tokens, tokens, tokens, tokens, tokens),
        async ([parentModel, childModel], [p1, c1, p2, c2, cp, cc]) => {
          const pm = parentModel as string;
          const cm = childModel as string;
          const childUsage = new TokenUsage({
            promptTokens: cp,
            completionTokens: cc,
            totalTokens: cp + cc,
            modelUsage: { [cm]: entry(cp, cc) },
          });
          const llm = scriptedLlm(
            resp("", {
              toolCalls: [new FakeToolCall("tc-h", "handoff_to_billing", "{}")],
              model: pm,
              prompt: p1,
              completion: c1,
            }),
            resp("done", { model: pm, prompt: p2, completion: c2 }),
          );
          const a = agent({
            name: "triage",
            handoffs: [new Handoff({ targetAgent: "billing", description: "billing q" })],
          });
          const rs = new RunState({ runId: "run-meter" });
          rs.pushAgent("triage");
          const response = await runLoop(llm, a, {
            state: rs,
            handoff: stubHandoff({ childUsage }),
          });
          expect(response.usage.modelUsage).toEqual({
            [pm]: entry(p1 + p2, c1 + c2),
            [cm]: entry(cp, cc),
          });
          expect(response.usage.promptTokens).toBe(p1 + p2 + cp);
          expect(response.usage.completionTokens).toBe(c1 + c2 + cc);
          expect(response.usage.totalTokens).toBe(p1 + c1 + p2 + c2 + cp + cc);
        },
      ),
      runs,
    );
  });
});
