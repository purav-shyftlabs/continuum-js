// Ported from tests/unit/agent/test_handoff_loop_guard.py @ continuum 2.1.0 (fa2f7de)
// The consecutive-handoff loop guard: a routing agent under return_to_parent=True that keeps sending
// the same target the same request gets a HandoffLoopError, while alternating targets, fan-out with
// distinct payloads and return_to_parent=False handoffs run on. Payloads and limits are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HandoffLoopError, MaxTurnsExceededError } from "../../../src/index.js";
import {
  ctx,
  handoffTc,
  llmFrom,
  resp,
  router,
  runLoop,
  runs,
  scriptedLlm,
  stateWith,
  stubHandoff,
  words,
} from "./executor-fakes.js";

const handoffResp = (target: string, args: Record<string, unknown> = {}) =>
  resp("", { toolCalls: [handoffTc(target, args)] });

describe("TestHandoffLoopGuard", () => {
  it("test_repeated_same_target_raises_handoff_loop_error", async () => {
    const err = await runLoop(scriptedLlm(handoffResp("billing")), router(["billing"]), {
      context: ctx(10),
      state: stateWith("triage"),
      handoff: stubHandoff(),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HandoffLoopError);
    expect(String(err)).toContain("billing");
    expect(String(err)).toContain("return_to_parent=False");
    expect((err as HandoffLoopError).count).toBeGreaterThanOrEqual(3);
  });

  it("test_guard_fires_before_max_turns", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 5, max: 60 }), async (maxTurns) => {
        const llm = scriptedLlm(handoffResp("billing"));
        await expect(
          runLoop(llm, router(["billing"]), {
            context: ctx(maxTurns),
            state: stateWith("triage"),
            handoff: stubHandoff(),
          }),
        ).rejects.toBeInstanceOf(HandoffLoopError);
        // Stopped at the guard threshold (3 handoffs, then the 4th turn trips it).
        expect(llm.chat).toHaveBeenCalledTimes(4);
      }),
      runs,
    );
  });
});

describe("TestGuardDoesNotMisfire", () => {
  it("test_alternating_targets_do_not_trip_guard", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 4, max: 12 }), async (maxTurns) => {
        const seq = ["billing", "technical"];
        const llm = llmFrom((i) => handoffResp(seq[i % 2] as string));
        await expect(
          runLoop(llm, router(seq), {
            context: ctx(maxTurns),
            state: stateWith("triage"),
            handoff: stubHandoff(),
          }),
        ).rejects.toBeInstanceOf(MaxTurnsExceededError);
      }),
      runs,
    );
  });

  it("test_fan_out_same_target_different_payload_does_not_trip_guard", async () => {
    const leads = fc.uniqueArray(fc.tuple(words, words), {
      minLength: 4,
      maxLength: 6,
      selector: ([name]) => name.toLowerCase().trim().replace(/\s+/g, " "),
    });
    await fc.assert(
      fc.asyncProperty(leads, async (ls) => {
        const llm = llmFrom((i) => {
          const [name, window] = ls[i % ls.length] as [string, string];
          return handoffResp("crm_lookup", {
            reason: `Summarize ${name}'s preferred contact window.`,
            context: `Lead: ${name}. Preferred window: ${window}.`,
          });
        });
        await expect(
          runLoop(llm, router(["crm_lookup"]), {
            context: ctx(8),
            state: stateWith("triage"),
            handoff: stubHandoff(),
          }),
        ).rejects.toBeInstanceOf(MaxTurnsExceededError);
        expect(llm.chat.mock.calls.length).toBeGreaterThan(3);
      }),
      runs,
    );
  });

  it("test_max_consecutive_handoffs_raises_the_threshold", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 4, max: 10 }), words, words, async (limit, r, c) => {
        const llm = scriptedLlm(handoffResp("billing", { reason: r, context: c }));
        const err = await runLoop(
          llm,
          router(["billing"], true, { maxConsecutiveHandoffs: limit }),
          {
            context: ctx(30),
            state: stateWith("triage"),
            handoff: stubHandoff(),
          },
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HandoffLoopError);
        expect((err as HandoffLoopError).count).toBeGreaterThanOrEqual(limit);
      }),
      runs,
    );
  });

  it("test_repeated_target_with_identical_payload_still_trips_guard", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (r, c) => {
        const llm = scriptedLlm(handoffResp("billing", { reason: r, context: c }));
        const err = await runLoop(llm, router(["billing"]), {
          context: ctx(20),
          state: stateWith("triage"),
          handoff: stubHandoff(),
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HandoffLoopError);
        expect((err as HandoffLoopError).count).toBeGreaterThanOrEqual(3);
      }),
      runs,
    );
  });

  it("test_return_to_parent_false_does_not_trip_guard", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (answer) => {
        const response = await runLoop(
          scriptedLlm(handoffResp("billing")),
          router(["billing"], false),
          {
            context: ctx(6),
            state: stateWith("triage"),
            handoff: stubHandoff({ content: answer }),
          },
        );
        expect(response.content).toBe(answer);
      }),
      runs,
    );
  });
});
