// Ported from tests/unit/test_issue02_llm_session.py @ continuum 2.1.0 (fa2f7de)
//
// The context-window part of Issue 02 (count_tokens returns a positive count for any model). The
// rest of the file (LLMClient.count_tokens, rate limiter, SummaryCache, compression) ports with
// 03-WP7.
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { ContextWindowManager } from "../../src/context-window.js";
import { encoderForModel } from "../../src/tokenizer.js";

// Parsing the cl100k_base rank table takes about 1.5 s (over 30 s on a loaded runtime): pay that
// one-time setup cost here, not inside the test.
beforeAll(() => void encoderForModel("totally-fake-model"), 120_000);

describe("TestContextWindowTokenFallback", () => {
  it("test_count_tokens_returns_positive", () => {
    const mgr = new ContextWindowManager();
    const count = mgr.countTokens(
      [{ role: "user", content: "a".repeat(300) }],
      "totally-fake-model",
    );
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(500);
    // Any model name, any content length: positive and below one token per character plus overhead.
    fc.assert(
      fc.property(fc.string(), fc.integer({ min: 1, max: 400 }), (model, n) => {
        const c = mgr.countTokens([{ role: "user", content: "a".repeat(n) }], model);
        expect(c).toBeGreaterThan(0);
        expect(c).toBeLessThanOrEqual(n + 7);
      }),
      { numRuns: 100 },
    );
  });
});
