// Ported from tests/integration/test_handoff_summarization_adversarial.py @ continuum 2.1.0 (fa2f7de)
// Every handoff summarization mode (FULL, RECENT_N, SUMMARY, HYBRID), async and sync, through
// the shared turn-boundary engine. Pure paths (no service), so it runs in the unit project.
// Conversation sizes and turn counts are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  findTurnBoundary,
  HistorySummarizer,
  summarizeConversation,
} from "../../src/handoff/history.js";
import { HistorySummarizationMode as Mode } from "../../src/types.js";

type Msg = Record<string, unknown>;
const runs = { numRuns: 25 };
const turns = fc.integer({ min: 1, max: 8 });

/** A conversation of `n` user/assistant pairs. */
function convo(n: number): Msg[] {
  const msgs: Msg[] = [];
  for (let i = 1; i <= n; i++) {
    msgs.push({ role: "user", content: `q${i}` });
    msgs.push({ role: "assistant", content: `a${i}` });
  }
  return msgs;
}
const userCount = (msgs: Msg[]) => msgs.filter((m) => m.role === "user").length;
const contents = (msgs: Msg[]) => msgs.map((m) => m.content);
/** The contents of the last `k` turns of `convo(n)`. */
const lastTurns = (n: number, k: number) => contents(convo(n).slice(2 * (n - k)));

/** Minimal async LLM stub for the SUMMARY path: contacts nothing real. */
class FakeLLM {
  calls = 0;
  constructor(
    private readonly content = "CONDENSED SUMMARY",
    private readonly raises = false,
  ) {}
  async chat(): Promise<{ content: string }> {
    this.calls++;
    if (this.raises) throw new Error("summarizer LLM unavailable");
    return { content: this.content };
  }
}

describe("TestFullMode", () => {
  it("test_full_returns_entire_history", async () => {
    await fc.assert(
      fc.asyncProperty(turns, async (n) => {
        const msgs = convo(n);
        const out = await new HistorySummarizer({ mode: Mode.FULL }).summarize(msgs);
        expect(contents(out)).toEqual(contents(msgs));
      }),
      runs,
    );
  });

  it("test_full_is_a_deepcopy_not_an_alias", async () => {
    await fc.assert(
      fc.asyncProperty(turns, async (n) => {
        const msgs = convo(n);
        const out = await new HistorySummarizer({ mode: Mode.FULL }).summarize(msgs);
        (out[0] as Msg).content = "MUTATED";
        expect(msgs[0]?.content).toBe("q1");
      }),
      runs,
    );
  });

  it("test_full_empty_history", async () => {
    expect(await new HistorySummarizer({ mode: Mode.FULL }).summarize([])).toEqual([]);
  });
});

describe("TestRecentNMode", () => {
  it("test_keeps_last_n_turns", async () => {
    await fc.assert(
      fc.asyncProperty(
        turns.chain((n) => fc.tuple(fc.constant(n), fc.integer({ min: 1, max: n }))),
        async ([n, k]) => {
          const out = await new HistorySummarizer({
            mode: Mode.RECENT_N,
            recentTurns: k,
          }).summarize(convo(n));
          expect(contents(out)).toEqual(lastTurns(n, k));
        },
      ),
      runs,
    );
  });

  it("test_n_larger_than_history_keeps_all", async () => {
    await fc.assert(
      fc.asyncProperty(turns, fc.integer({ min: 0, max: 90 }), async (n, extra) => {
        const msgs = convo(n);
        const out = await new HistorySummarizer({
          mode: Mode.RECENT_N,
          recentTurns: n + extra,
        }).summarize(msgs);
        expect(out).toHaveLength(msgs.length);
      }),
      runs,
    );
  });

  it("test_single_message_no_user_turn", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.integer({ min: 1, max: 10 }), async (text, k) => {
        const msgs = [{ role: "assistant", content: text }];
        const out = await new HistorySummarizer({ mode: Mode.RECENT_N, recentTurns: k }).summarize(
          msgs,
        );
        expect(out).toEqual(msgs);
      }),
      runs,
    );
  });

  it("test_recent_turns_zero_keeps_nothing", async () => {
    await fc.assert(
      fc.asyncProperty(turns, async (n) => {
        const out = await new HistorySummarizer({ mode: Mode.RECENT_N, recentTurns: 0 }).summarize(
          convo(n),
        );
        expect(userCount(out)).toBe(0);
      }),
      runs,
    );
  });

  it("test_negative_recent_turns_does_not_crash", async () => {
    await fc.assert(
      fc.asyncProperty(turns, fc.integer({ min: -1000, max: -1 }), async (n, k) => {
        const out = await new HistorySummarizer({ mode: Mode.RECENT_N, recentTurns: k }).summarize(
          convo(n),
        );
        expect(Array.isArray(out)).toBe(true);
      }),
      runs,
    );
  });
});

describe("TestSummaryMode", () => {
  it("test_summary_with_llm_collapses_to_one_message", async () => {
    await fc.assert(
      fc.asyncProperty(turns, fc.stringMatching(/^[a-z ]{1,20}$/), async (n, gist) => {
        const llm = new FakeLLM(gist);
        const out = await new HistorySummarizer({ mode: Mode.SUMMARY }).summarize(convo(n), llm);
        expect(llm.calls).toBe(1);
        expect(out).toHaveLength(1);
        expect(out[0]?.content).toContain(gist);
      }),
      runs,
    );
  });

  it("test_summary_without_llm_falls_back_to_text", async () => {
    await fc.assert(
      fc.asyncProperty(turns, async (n) => {
        const out = await new HistorySummarizer({ mode: Mode.SUMMARY }).summarize(convo(n), null);
        expect(out).toHaveLength(1);
        expect(out[0]?.content).toContain("q1");
      }),
      runs,
    );
  });

  it("test_summary_llm_failure_falls_back_to_text", async () => {
    await fc.assert(
      fc.asyncProperty(turns, async (n) => {
        const out = await new HistorySummarizer({ mode: Mode.SUMMARY }).summarize(
          convo(n),
          new FakeLLM(undefined, true),
        );
        expect(out).toHaveLength(1);
        expect(out[0]?.content).toContain("q1");
      }),
      runs,
    );
  });

  it("test_summary_empty_history", async () => {
    expect(await new HistorySummarizer({ mode: Mode.SUMMARY }).summarize([], null)).toEqual([]);
  });
});

describe("TestHybridMode", () => {
  it("test_hybrid_summary_plus_recent", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .integer({ min: 2, max: 8 })
          .chain((n) => fc.tuple(fc.constant(n), fc.integer({ min: 1, max: n - 1 }))),
        async ([n, k]) => {
          const out = await new HistorySummarizer({ mode: Mode.HYBRID, recentTurns: k }).summarize(
            convo(n),
            new FakeLLM("older stuff"),
          );
          expect(out[0]?.content).toContain("older stuff");
          expect(out).toHaveLength(1 + 2 * k);
          expect(contents(out.slice(1))).toEqual(lastTurns(n, k));
        },
      ),
      runs,
    );
  });

  it("test_hybrid_n_covers_all_skips_summary", async () => {
    await fc.assert(
      fc.asyncProperty(turns, fc.integer({ min: 0, max: 20 }), async (n, extra) => {
        const msgs = convo(n);
        const out = await new HistorySummarizer({
          mode: Mode.HYBRID,
          recentTurns: n + extra,
        }).summarize(msgs);
        expect(contents(out)).toEqual(contents(msgs));
      }),
      runs,
    );
  });

  it("test_hybrid_zero_summarizes_everything", async () => {
    await fc.assert(
      fc.asyncProperty(turns, async (n) => {
        const out = await new HistorySummarizer({ mode: Mode.HYBRID, recentTurns: 0 }).summarize(
          convo(n),
          new FakeLLM("summary"),
        );
        expect(out).toHaveLength(1);
      }),
      runs,
    );
  });
});

describe("TestSyncWrapperParity", () => {
  it("test_sync_recent_n_matches_async_semantics", async () => {
    await fc.assert(
      fc.asyncProperty(turns, fc.integer({ min: -2, max: 10 }), async (n, k) => {
        const msgs = convo(n);
        const sync = summarizeConversation(msgs, Mode.RECENT_N, k);
        const asyncOut = await new HistorySummarizer({
          mode: Mode.RECENT_N,
          recentTurns: k,
        }).summarize(msgs);
        expect(sync).toEqual(asyncOut);
        if (k >= 1 && k <= n) expect(contents(sync)).toEqual(lastTurns(n, k));
      }),
      runs,
    );
  });

  it("test_sync_recent_n_zero_keeps_nothing", () => {
    fc.assert(
      fc.property(turns, (n) => {
        expect(userCount(summarizeConversation(convo(n), Mode.RECENT_N, 0))).toBe(0);
      }),
      runs,
    );
  });
});

describe("TestTurnBoundary", () => {
  it("test_boundary_last_turn", () => {
    fc.assert(
      fc.property(turns, (n) => {
        expect(findTurnBoundary(convo(n), 1)).toBe(2 * (n - 1));
      }),
      runs,
    );
  });

  it("test_boundary_n_too_large_returns_zero", () => {
    fc.assert(
      fc.property(turns, fc.integer({ min: 0, max: 100 }), (n, extra) => {
        expect(findTurnBoundary(convo(n), n + extra)).toBe(0);
      }),
      runs,
    );
  });

  it("test_boundary_zero_should_be_end_of_history", () => {
    fc.assert(
      fc.property(turns, fc.integer({ min: -100, max: 0 }), (n, k) => {
        const msgs = convo(n);
        expect(findTurnBoundary(msgs, k)).toBe(msgs.length);
      }),
      runs,
    );
  });
});
