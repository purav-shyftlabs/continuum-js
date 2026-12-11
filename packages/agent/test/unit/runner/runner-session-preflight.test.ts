// Ported from tests/unit/test_runner_session_preflight.py @ continuum 2.1.0 (fa2f7de)
// The session guardrail in AgentRunner._prepareRun: stateless runs never look the session up; a
// session_id naming a missing session warns (raises in strict mode, per call or per config); a
// user_id mismatch on an existing session warns; degraded persistence never alarms.
import { SessionNotCreatedError } from "@shyftlabs/continuum-session";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cleanId,
  disabledMemory,
  makeAgent,
  makeRunner,
  runs,
  sessionClient,
  sessionMetadata,
  warningText,
} from "./runner-fakes.js";

type SC = ReturnType<typeof sessionClient>;

const runnerFor = (sc: SC) =>
  makeRunner({ sessionClient: sc as never, memoryClient: disabledMemory() as never });

const logs = () => captureLogs({ logger: "continuum.agent.runner" });

/** Two distinct clean ids. */
const twoIds = fc.tuple(cleanId, cleanId).filter(([a, b]) => a !== b);

describe("TestStatelessRuns", () => {
  it("test_no_session_id_skips_lookup", async () => {
    const sc = sessionClient({ strict: true });
    const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello");
    expect(result.success).toBe(true);
    expect(sc.getSessionMetadata).not.toHaveBeenCalled();
  });

  it("test_user_id_only_is_stateless_no_raise", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (uid) => {
        // user_id without session_id is a valid stateless pattern, even in strict mode.
        const sc = sessionClient({ strict: true });
        const log = logs();
        const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", { userId: uid });
        expect(result.success).toBe(true);
        expect(sc.getSessionMetadata).not.toHaveBeenCalled();
        expect(warningText(log.records)).not.toContain("does not create sessions");
      }),
      runs,
    );
  });
});

describe("TestSessionNotCreated", () => {
  it("test_missing_session_warns_by_default", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (sid) => {
        const sc = sessionClient({ strict: false });
        const log = logs();
        const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", { sessionId: sid });
        expect(result.success).toBe(true); // non-breaking: run proceeds
        expect(warningText(log.records)).toContain("get_or_create_session");
      }),
      runs,
    );
  });

  it("test_missing_session_raises_when_strict_config", async () => {
    const sc = sessionClient({ strict: true });
    await expect(
      runnerFor(sc)._prepareRun(makeAgent(), "hello", { sessionId: "abc" }),
    ).rejects.toBeInstanceOf(SessionNotCreatedError);
  });

  it("test_missing_session_raises_when_require_session_true", async () => {
    const sc = sessionClient({ strict: false });
    await expect(
      runnerFor(sc)._prepareRun(makeAgent(), "hello", { sessionId: "abc", requireSession: true }),
    ).rejects.toBeInstanceOf(SessionNotCreatedError);
  });

  it("test_require_session_false_overrides_strict_config", async () => {
    const sc = sessionClient({ strict: true });
    const log = logs();
    const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", {
      sessionId: "abc",
      requireSession: false,
    });
    expect(result.success).toBe(true);
    expect(warningText(log.records)).toContain("get_or_create_session");
  });
});

describe("TestUserIdMismatch", () => {
  it("test_mismatch_warns", async () => {
    await fc.assert(
      fc.asyncProperty(twoIds, async ([owner, caller]) => {
        const sc = sessionClient({ metadata: sessionMetadata(owner) });
        const log = logs();
        const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", {
          sessionId: "abc",
          userId: caller,
        });
        expect(result.success).toBe(true);
        expect(warningText(log.records)).toContain("user_id mismatch");
      }),
      runs,
    );
  });

  it("test_matching_user_id_no_warn", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, async (uid) => {
        const sc = sessionClient({ metadata: sessionMetadata(uid) });
        const log = logs();
        const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", {
          sessionId: "abc",
          userId: uid,
        });
        expect(result.success).toBe(true);
        expect(warningText(log.records)).not.toContain("user_id mismatch");
      }),
      runs,
    );
  });

  it("test_existing_session_no_created_warning", async () => {
    const sc = sessionClient({ metadata: sessionMetadata("alice"), strict: true });
    const log = logs();
    const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", {
      sessionId: "abc",
      userId: "alice",
    });
    expect(result.success).toBe(true);
    expect(warningText(log.records)).not.toContain("does not create sessions");
  });
});

describe("TestDegradedPersistence", () => {
  it("test_degraded_missing_does_not_raise_even_strict", async () => {
    // Redis down in degrade mode: a real session reads back as None; never alarm about it.
    const sc = sessionClient({ strict: true, degraded: true });
    const log = logs();
    const result = await runnerFor(sc)._prepareRun(makeAgent(), "hello", {
      sessionId: "abc",
      requireSession: true,
    });
    expect(result.success).toBe(true);
    expect(warningText(log.records)).not.toContain("does not create sessions");
  });
});
