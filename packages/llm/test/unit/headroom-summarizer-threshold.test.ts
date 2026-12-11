// Ported from tests/unit/llm/test_headroom_summarizer_threshold.py @ continuum 2.1.0 (fa2f7de)
//
// With Headroom on, the summarizer's trigger is raised to max(compression_threshold,
// headroom_context_threshold): a user's higher threshold wins, a lower bump never lowers it.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ProgressiveContextManager } from "../../src/context-management.js";
import {
  CompressionStrategy,
  ContextManagementConfig,
} from "../../src/context-management-types.js";
import {
  type ContextWindowManager,
  TruncationResult,
  TruncationStrategy,
} from "../../src/context-window.js";

const MESSAGES = [{ role: "user", content: "hello" }];

/** Manager with a stubbed window manager: fixed limit and fixed token count. */
function manager(tokenCount: number, limit = 1000, threshold = 0.8): ProgressiveContextManager {
  const cwm = {
    getModelLimitsAsync: vi.fn(async () => ({ effectiveInputLimit: limit })),
    countTokens: vi.fn(() => tokenCount),
    truncateMessages: vi.fn(() => [
      MESSAGES,
      new TruncationResult({
        originalTokenCount: tokenCount,
        truncatedTokenCount: 10,
        messagesRemoved: 0,
        wasTruncated: true,
        strategyUsed: TruncationStrategy.KEEP_SYSTEM_AND_RECENT,
      }),
    ]),
  } as unknown as ContextWindowManager;
  const config = new ContextManagementConfig({
    enabled: true,
    compressionThreshold: threshold,
    compressionStrategy: CompressionStrategy.TRUNCATE_OLDEST, // no LLM call needed
  });
  return new ProgressiveContextManager({ config, contextWindowManager: cwm });
}

const compressed = async (m: ProgressiveContextManager) =>
  (await m.compressIfNeeded(MESSAGES, "gpt-4o"))[1].wasCompressed;

describe("TestHeadroomRaisesSummarizerThreshold", () => {
  it("test_between_thresholds_no_compression_when_headroom_on", async () => {
    overrideSettings({ headroomEnabled: true, headroomContextThreshold: 0.92 });
    expect(await compressed(manager(850))).toBe(false);
  });

  it("test_between_thresholds_compresses_when_headroom_off", async () => {
    overrideSettings({ headroomEnabled: false });
    expect(await compressed(manager(850))).toBe(true);
  });

  it("test_above_raised_threshold_still_compresses", async () => {
    overrideSettings({ headroomEnabled: true, headroomContextThreshold: 0.92 });
    expect(await compressed(manager(950))).toBe(true);
  });

  it("test_user_configured_higher_threshold_wins", async () => {
    overrideSettings({ headroomEnabled: true, headroomContextThreshold: 0.92 });
    const m = manager(930);
    m.config.compressionThreshold = 0.95;
    expect(await compressed(m)).toBe(false);
  });

  it("test_bump_never_lowers_threshold", async () => {
    overrideSettings({ headroomEnabled: true, headroomContextThreshold: 0.5 });
    expect(await compressed(manager(700))).toBe(false);
    // In general: compress exactly when tokens > int(limit * max(user, bump)) with Headroom on,
    // and > int(limit * user) with it off.
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 1, max: 5000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.boolean(),
        async (tokens, limit, user, bump, on) => {
          overrideSettings({ headroomEnabled: on, headroomContextThreshold: bump });
          const ratio = on ? Math.max(user, bump) : user;
          expect(await compressed(manager(tokens, limit, user))).toBe(
            tokens > Math.trunc(limit * ratio),
          );
        },
      ),
      { numRuns: 60 },
    );
  });
});
