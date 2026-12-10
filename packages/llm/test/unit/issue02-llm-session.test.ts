// Ported from tests/unit/test_issue02_llm_session.py @ continuum 2.1.0 (fa2f7de)
//
// The LLM part of Issue 02 beyond the context window (issue02-context-window.test.ts): client token
// counting, the rate limiter, SummaryCache bounds, StreamChunk null safety, the empty-message guard
// and the tool-I/O cut guard of the summarizer.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { LLMClient } from "../../src/client.js";
import { LLMRateLimiter, type RateLimiterClock } from "../../src/client-support.js";
import { LLMConfig } from "../../src/config.js";
import { ProgressiveContextManager } from "../../src/context-management.js";
import {
  ContextManagementConfig,
  carriesToolIo,
  SummaryCache,
} from "../../src/context-management-types.js";
import { StreamChunk } from "../../src/types.js";

const fakeModel = "nonexistent-model-xyz";
const client = () =>
  new LLMClient({ config: new LLMConfig({ model: fakeModel }), enableLangfuse: false });

describe("TestCountTokensFallback", () => {
  it("test_returns_estimate_on_exception", () => {
    const count = client().countTokens(
      [{ role: "user", content: "Hello world, this is a test message" }],
      fakeModel,
    );
    expect(count).toBeGreaterThan(0);
  });

  it("test_estimate_is_positive_for_long_content", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 400 }), (n) => {
        const count = client().countTokens([{ role: "user", content: "a".repeat(n) }], fakeModel);
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThan(500);
      }),
      { numRuns: 40 },
    );
  });
});

/** A manual clock: `now` only moves when the test (or a sleep) advances it. */
function manualClock(): RateLimiterClock & { t: number; slept: number[] } {
  const clock = {
    t: 0,
    slept: [] as number[],
    now: () => clock.t,
    sleep: async (s: number) => {
      clock.slept.push(s);
      clock.t += s;
    },
  };
  return clock;
}

describe("TestLLMRateLimiter", () => {
  it("test_rate_limiter_allows_initial_request", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 10_000 }), async (rpm) => {
        const rl = new LLMRateLimiter(rpm, manualClock());
        await rl.acquire();
        expect(rl.tokens).toBe(rpm - 1);
      }),
      { numRuns: 30 },
    );
  });

  it("test_rate_limiter_with_low_rpm_handled", async () => {
    const rl = new LLMRateLimiter(120);
    await rl.acquire();
    expect(rl.tokens).toBe(119);
    const t0 = performance.now();
    await rl.acquire();
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(Math.abs(rl.tokens - 118)).toBeLessThan(0.1);
  });
});

describe("TestSummaryCacheBounded", () => {
  const msgs = (s: string) => [{ role: "user", content: s }];

  it("test_evicts_when_over_max_size", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 20 }), (max, n) => {
        const cache = new SummaryCache(3600, max);
        for (let i = 0; i < n; i++)
          cache.set(msgs(`message-${i}`), [{ role: "assistant", content: `s${i}` }]);
        expect(cache.cache.size).toBe(Math.min(max, n));
      }),
      { numRuns: 40 },
    );
  });

  it("test_expired_entries_evicted", () => {
    const cache = new SummaryCache(0, 10); // TTL=0 expires immediately
    cache.set(msgs("hello"), [{ role: "assistant", content: "hi" }]);
    expect(cache.get(msgs("hello"))).toBeNull();
    expect(cache.cache.size).toBe(0);
  });

  it("test_get_refreshes_lru_timestamp", () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const cache = new SummaryCache(3600, 2);
    cache.set(msgs("first"), [{ role: "assistant", content: "s1" }]);
    now += 10;
    cache.set(msgs("second"), [{ role: "assistant", content: "s2" }]);
    now += 10;
    cache.get(msgs("first")); // refresh
    now += 10;
    cache.set(msgs("third"), [{ role: "assistant", content: "s3" }]);
    expect(cache.get(msgs("first"))).not.toBeNull();
    expect(cache.get(msgs("second"))).toBeNull();
    expect(cache.cache.size).toBe(2);
  });
});

describe("TestStreamChunkNullSafety", () => {
  it("test_from_empty_chunk", () => {
    const result = StreamChunk.fromOpenaiChunk({ choices: null, id: "ch-1", model: "test" });
    expect(result.content).toBeNull();
    expect(result.finish_reason).toBeNull();
    expect(result.is_finished).toBe(false);
  });

  it("test_from_chunk_with_delta_no_content", () => {
    const result = StreamChunk.fromOpenaiChunk({
      choices: [
        { delta: { content: null, role: "assistant", tool_calls: null }, finish_reason: null },
      ],
      id: "ch-2",
      model: "test",
    });
    expect(result.content).toBeNull();
    expect(result.role).toBe("assistant");
  });

  it("test_from_chunk_with_finish_reason", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.constantFrom("stop", "length", "tool_calls")),
        (content, finish) => {
          const result = StreamChunk.fromOpenaiChunk({
            choices: [{ delta: { content, role: null, tool_calls: null }, finish_reason: finish }],
            id: "ch-3",
            model: "gpt-4",
          });
          expect(result.content).toBe(content);
          expect(result.finish_reason).toBe(finish);
          expect(result.is_finished).toBe(finish !== null);
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("TestCompressSummarizeEmptyGuard", () => {
  it("test_empty_messages_returns_empty", async () => {
    const mgr = new ProgressiveContextManager();
    const [result, compression] = await mgr.compressSummarize(
      [],
      "gpt-4",
      new ContextManagementConfig(),
    );
    expect(result).toEqual([]);
    expect(compression.wasCompressed).toBe(false);
  });
});

describe("TestCarriesToolIO", () => {
  it("test_plain_messages_are_safe_cut_points", () => {
    fc.assert(
      fc.property(fc.constantFrom("user", "assistant", "system"), fc.string(), (role, content) => {
        expect(carriesToolIo({ role, content })).toBe(false);
      }),
      { numRuns: 30 },
    );
  });

  it("test_openai_tool_call_and_tool_role_detected", () => {
    expect(carriesToolIo({ role: "tool", content: "result" })).toBe(true);
    expect(carriesToolIo({ role: "assistant", content: "", tool_calls: [{ id: "c1" }] })).toBe(
      true,
    );
    expect(carriesToolIo({ role: "assistant", content: "", tool_calls: [] })).toBe(false);
  });

  it("test_anthropic_tool_use_and_result_blocks_detected", () => {
    expect(
      carriesToolIo({ role: "assistant", content: [{ type: "tool_use", id: "t1", input: {} }] }),
    ).toBe(true);
    expect(
      carriesToolIo({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] }),
    ).toBe(true);
    expect(carriesToolIo({ role: "user", content: [{ type: "text", text: "x" }] })).toBe(false);
  });

  it("test_cut_walks_back_past_anthropic_tool_result_user", async () => {
    const llmClient = { chat: vi.fn(async () => ({ content: "summary" })) };
    const mgr = new ProgressiveContextManager({ llmClient });
    const config = new ContextManagementConfig({ keepRecentMessages: 1 });
    const messages = [
      { role: "user", content: "older turn" },
      { role: "assistant", content: "plain reply" }, // clean boundary
      { role: "assistant", content: [{ type: "tool_use", id: "t1", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] },
    ];
    const [result] = await mgr.compressSummarize(messages, "gpt-4", config);
    const kept = result.filter(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as { type?: string }[]).some(
          (b) => b.type === "tool_use" || b.type === "tool_result",
        ),
    );
    expect(kept).toHaveLength(2);
  });
});
