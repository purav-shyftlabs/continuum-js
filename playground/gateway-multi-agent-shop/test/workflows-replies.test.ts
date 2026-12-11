// Ported from playground/gateway-multi-agent-shop/test_workflows.py @ continuum 2.1.0 (fa2f7de)
// The reply notes: the workflows log each System One decision, and a System One mode appends the
// ones made for this message to its reply. The lines are the SDK's own log formats
// (reflection.ts, supervised.ts, quality-gate.ts, loop.ts); scores and probabilities are generated.
import { getLogger } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BaseWorkflow } from "../src/workflows/index.ts";
import { chatWith, JEV, type Logged, shop, useBackend } from "./helpers.ts";

const runs = { numRuns: 15 };
/** A probability or score as the SDK prints it ("0.830"). */
const prob = (digits = 3): fc.Arbitrary<string> =>
  fc.integer({ min: 0, max: 10 ** digits }).map((n) => (n / 10 ** digits).toFixed(digits));
const below = (bar: number, digits = 3): fc.Arbitrary<string> =>
  fc
    .integer({ min: 0, max: Math.round(bar * 10 ** digits) - 1 })
    .map((n) => (n / 10 ** digits).toFixed(digits));
const atLeast = (bar: number, digits = 3): fc.Arbitrary<string> =>
  fc
    .integer({ min: Math.round(bar * 10 ** digits), max: 10 ** digits })
    .map((n) => (n / 10 ** digits).toFixed(digits));

describe("TestTheReplyShowsWhatSystemOneDid", () => {
  useBackend(JEV);

  it("test_the_decisions_are_appended_with_the_backend", async () => {
    await fc.assert(
      fc.asyncProperty(prob(), async (p) => {
        const reply = await chatWith("supervised-system-one", {
          logged: [`quality gate decided_by=system_one backend=openrouter p_pass=${p} -> pass`],
        });
        vi.restoreAllMocks();
        expect(reply.startsWith("the reply")).toBe(true);
        expect(reply).toContain(`[System One · ${JEV}]`);
        expect(reply).toContain(`p_pass=${p} -> pass`);
      }),
      runs,
    );
  });

  it("test_lines_from_outside_this_message_are_not_shown", async () => {
    const reply = await chatWith("supervised-system-one", {
      before: ["decided_by=system_one p_pass=0.111 (another message)"],
      logged: ["decided_by=system_one p_pass=0.950 -> pass"],
    });
    expect(reply).toContain("0.950");
    expect(reply).not.toContain("0.111");
  });

  it("test_two_messages_at_once_each_get_only_their_own_lines", async () => {
    // The web UI serves requests concurrently on one event loop: a reply must not pick up a
    // decision made for another user's message.
    const gate = getLogger("continuum.agent.workflow._quality_gate");
    const wf = shop("reflection-system-one");
    vi.spyOn(BaseWorkflow.prototype, "chat").mockImplementation(async (message: string) => {
      await Promise.resolve();
      gate.info(`decided_by=system_one for ${message}`);
      await Promise.resolve();
      return `reply to ${message}`;
    });
    const [a, b] = await Promise.all([wf.chat("A", "u1", "c1"), wf.chat("B", "u2", "c2")]);
    expect(a).toContain("for A");
    expect(a).not.toContain("for B");
    expect(b).toContain("for B");
    expect(b).not.toContain("for A");
  });

  it("test_no_decision_is_said_plainly", async () => {
    expect(await chatWith("loop-system-one")).toContain("no System One decision");
  });

  it("test_the_router_mode_shows_them_too", async () => {
    const reply = await chatWith("router-system-one", {
      logged: [
        "Router 'router-shop' decided_by=system_one backend=openrouter route=cart-agent p=0.910",
      ],
    });
    expect(reply).toContain("route=cart-agent");
  });

  it("test_the_original_modes_add_nothing", async () => {
    const reply = await chatWith("reflection", { logged: ["decided_by=system_one p_pass=0.9"] });
    expect(reply).toBe("the reply");
  });
});

const attempt = (n: number): Logged => [
  "reflection",
  `ReflectionAgent 'reflection-shop': attempt ${n} / 3`,
];
const gate = (p: string, to: string): Logged =>
  "ReflectionAgent 'reflection-shop' quality gate decided_by=system_one " +
  `backend=openrouter p_pass=${p} threshold=0.9 -> ${to}`;
const verdict = (outcome: string): Logged => [
  "reflection",
  `===== CRITIQUE VERDICT [reflection-shop] =====\noutcome=${outcome} reason=<withheld>\n=========================`,
];
const ASK = "ask the LLM judge";

describe("TestTheCriticVerdictIsShownPerDraft", () => {
  useBackend(JEV);
  const reflect = (...events: Logged[]): Promise<string> =>
    chatWith("reflection-system-one", { logged: events });

  it("test_each_draft_shows_system_ones_score_and_the_critics_verdict", async () => {
    await fc.assert(
      fc.asyncProperty(below(0.9), below(0.9), async (p1, p2) => {
        const reply = await reflect(
          attempt(1),
          gate(p1, ASK),
          verdict("NEEDS IMPROVEMENT"),
          attempt(2),
          gate(p2, ASK),
          verdict("PASS"),
        );
        vi.restoreAllMocks();
        expect(reply).toContain(
          `draft 1: System One p_pass ${p1} (needs ≥ 0.9) → critic: NEEDS IMPROVEMENT`,
        );
        expect(reply).toContain(`draft 2: System One p_pass ${p2} (needs ≥ 0.9) → critic: PASS`);
        expect(reply).not.toContain("<withheld>"); // the critic's reason is content
      }),
      runs,
    );
  });

  it("test_a_confident_pass_says_no_critic_was_asked", async () => {
    await fc.assert(
      fc.asyncProperty(atLeast(0.9), async (p) => {
        const reply = await reflect(attempt(1), gate(p, "pass"), [
          "reflection",
          `ReflectionAgent 'reflection-shop': passed by the System One classifier on attempt 1 (p_pass=${p})`,
        ]);
        vi.restoreAllMocks();
        expect(reply).toContain(`draft 1: System One p_pass ${p} (≥ 0.9) → passed, no critic call`);
      }),
      runs,
    );
  });

  it("test_the_last_draft_is_marked_unchecked", async () => {
    // maxReflections=2: the third draft is returned without a check.
    const reply = await reflect(
      attempt(1),
      gate("0.230", ASK),
      verdict("NEEDS IMPROVEMENT"),
      attempt(2),
      gate("0.510", ASK),
      verdict("NEEDS IMPROVEMENT"),
      attempt(3),
    );
    expect(reply).toContain("draft 3: last attempt, returned without a check");
  });

  it("test_an_unavailable_critic_is_said_so", async () => {
    const reply = await reflect(attempt(1), gate("0.400", ASK), [
      "reflection",
      "ReflectionAgent 'reflection-shop': critique unavailable on attempt 1; returning the current draft unverified (not treated as PASS)",
    ]);
    expect(reply).toContain(
      "draft 1: System One p_pass 0.400 (needs ≥ 0.9) → critic: unavailable, returned unverified",
    );
  });

  it("test_the_kill_switch_shows_the_critic_alone", async () => {
    const reply = await reflect(
      attempt(1),
      "ReflectionAgent 'reflection-shop' quality gate decided_by=legacy (SYSTEM_ONE_DISABLED)",
      verdict("PASS"),
    );
    expect(reply).toContain("draft 1: System One off (SYSTEM_ONE_DISABLED) → critic: PASS");
  });

  it("test_a_failed_system_one_check_still_shows_the_critic", async () => {
    const reply = await reflect(
      attempt(1),
      "ReflectionAgent 'reflection-shop': System One quality check failed (SystemOneTimeoutError); using the LLM judge",
      verdict("PASS"),
    );
    expect(reply).toContain("draft 1: System One failed (SystemOneTimeoutError) → critic: PASS");
  });
});

// Live, loop-system-one ran all 5 rounds; the note never said the loop had stopped at its cap
// rather than finished.
describe("TestTheLoopNoteSaysWhenItRanOutOfRounds", () => {
  useBackend(JEV);
  const check = (p: string, to: string): Logged => [
    "loop",
    `Loop termination decided_by=system_one backend=openrouter p_complete=${p} threshold=0.5 -> ${to}`,
  ];

  it("test_hitting_the_cap_is_said", async () => {
    const reply = await chatWith("loop-system-one", {
      logged: [
        ...Array(5).fill(check("0.020", "continue")),
        ["loop", "Loop reached max iterations (5)"],
      ],
    });
    expect(reply).toContain("stopped at max_iterations=5 without completing");
  });

  it("test_a_normal_stop_says_nothing_extra", async () => {
    const reply = await chatWith("loop-system-one", { logged: [check("0.910", "stop")] });
    expect(reply).not.toContain("max_iterations");
    expect(reply).toContain("-> stop");
  });
});

const sAttempt = (n: number): Logged => [
  "supervised",
  `SupervisedSequential step 1/1 'writer-agent' — attempt ${n}`,
];
const sGate = (p: string, to: string): Logged =>
  "SupervisedSequentialAgent 'supervised-shop' step 1 quality gate decided_by=system_one " +
  `backend=openrouter p_pass=${p} threshold=0.9 -> ${to}`;
const sScore = (s: string): Logged => [
  "supervised",
  `SupervisedSequential step 1 'writer-agent' score=${s} (threshold=0.7)`,
];

describe("TestTheSupervisorScoreIsShownPerAttempt", () => {
  useBackend(JEV);
  const supervise = (...events: Logged[]): Promise<string> =>
    chatWith("supervised-system-one", { logged: events });

  it("test_a_first_attempt_the_supervisor_accepts", async () => {
    await fc.assert(
      fc.asyncProperty(below(0.9), atLeast(0.7, 2), async (p, s) => {
        const reply = await supervise(sAttempt(1), sGate(p, ASK), sScore(s), [
          "supervised",
          `SupervisedSequential step 1 passed (score=${s})`,
        ]);
        vi.restoreAllMocks();
        expect(reply).toContain(
          `step 1, attempt 1: System One p_pass ${p} (needs ≥ 0.9) → supervisor: score ${s} (passes ≥ 0.7)`,
        );
      }),
      runs,
    );
  });

  it("test_a_retry_and_then_a_pass", async () => {
    await fc.assert(
      fc.asyncProperty(
        below(0.9),
        below(0.7, 2),
        below(0.9),
        atLeast(0.7, 2),
        async (p1, s1, p2, s2) => {
          const reply = await supervise(
            sAttempt(1),
            sGate(p1, ASK),
            sScore(s1),
            [
              "supervised",
              `SupervisedSequential step 1 below threshold (score=${s1}) — retrying with feedback`,
            ],
            sAttempt(2),
            sGate(p2, ASK),
            sScore(s2),
          );
          vi.restoreAllMocks();
          expect(reply).toContain(
            `attempt 1: System One p_pass ${p1} (needs ≥ 0.9) → supervisor: score ${s1} (needs ≥ 0.7), retried`,
          );
          expect(reply).toContain(
            `attempt 2: System One p_pass ${p2} (needs ≥ 0.9) → supervisor: score ${s2} (passes ≥ 0.7)`,
          );
        },
      ),
      runs,
    );
  });

  it("test_a_confident_pass_says_no_supervisor_was_asked", async () => {
    const reply = await supervise(sAttempt(1), sGate("0.940", "pass"));
    expect(reply).toContain(
      "step 1, attempt 1: System One p_pass 0.940 (≥ 0.9) → passed, no supervisor call",
    );
  });

  it("test_retries_running_out_is_said", async () => {
    const reply = await supervise(sAttempt(3), sGate("0.500", ASK), sScore("0.62"), [
      "supervised",
      "SupervisedSequential step 1 exhausted retries (best score=0.65)",
    ]);
    expect(reply).toContain(
      "attempt 3: System One p_pass 0.500 (needs ≥ 0.9) → supervisor: score 0.62 (needs ≥ 0.7), retries exhausted",
    );
  });

  it("test_an_unscored_output_is_said", async () => {
    const reply = await supervise(sAttempt(1), sGate("0.600", ASK), [
      "supervised",
      "SupervisedSequential step 1 'writer-agent': supervisor could not score the output (timeout); keeping it unscored",
    ]);
    expect(reply).toContain(
      "attempt 1: System One p_pass 0.600 (needs ≥ 0.9) → supervisor: could not score, kept unscored",
    );
  });

  it("test_the_kill_switch_shows_the_supervisor_alone", async () => {
    const reply = await supervise(
      sAttempt(1),
      "SupervisedSequentialAgent 'supervised-shop' step 1 quality gate decided_by=legacy (SYSTEM_ONE_DISABLED)",
      sScore("0.85"),
    );
    expect(reply).toContain(
      "attempt 1: System One off (SYSTEM_ONE_DISABLED) → supervisor: score 0.85 (passes ≥ 0.7)",
    );
  });

  it("test_a_failed_system_one_check_still_shows_the_supervisor", async () => {
    const reply = await supervise(
      sAttempt(1),
      "SupervisedSequentialAgent 'supervised-shop' step 1: System One quality check failed (SystemOneTimeoutError); using the LLM judge",
      sScore("0.85"),
    );
    expect(reply).toContain(
      "attempt 1: System One failed (SystemOneTimeoutError) → supervisor: score 0.85 (passes ≥ 0.7)",
    );
  });
});
