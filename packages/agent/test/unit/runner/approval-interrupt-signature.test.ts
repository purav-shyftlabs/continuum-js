// TS-only: signed paused states (RunnerConfig.runStateSecret) and the atomic cross-process resume
// claim (RunStateManager.claimResume, Redis SET NX). Texts and secrets are generated.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunnerConfig } from "../../../src/config.js";
import { RunStateManager, type RunStateRedis } from "../../../src/persistence/state.js";
import { claimRun, planResume, releaseRun } from "../../../src/runner/resume.js";
import { signRunState, verifyRunState } from "../../../src/runner/state-signature.js";
import { answers, asksThen, callOf, clone, ops, runnerOf } from "./approval-interrupt-fakes.js";

type Dict = Record<string, unknown>;

const secret = fc.stringMatching(/^[A-Za-z0-9]{16,40}$/);
const text = fc.stringMatching(/^[a-z]{1,10}$/);

/** Pause a run whose runner signs with `key`; returns the agent, tool log and the paused state. */
async function pausedSigned(key: string | null, word: string) {
  const s = await ops();
  const config = new RunnerConfig({ persistState: false, runStateSecret: key });
  const first = await runnerOf(asksThen([callOf("call_0", s.toolName, { text: word })]), {
    config,
  }).run(s.agent, "go");
  return { ...s, config, state: clone(first.runState) as Dict };
}

describe("signed paused states (TS-only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a signed state resumes; any change to it, a missing signature or another secret is refused", async () => {
    await fc.assert(
      fc.asyncProperty(secret, secret, text, text, async (key, other, word, forged) => {
        fc.pre(key !== other && word !== forged);
        const { agent, config, invoked, state } = await pausedSigned(key, word);
        const resume = state.metadata as { resume: Dict };
        expect(resume.resume.signature).toMatch(/^[0-9a-f]{64}$/);

        // Changed arguments of the pending call.
        const tampered = clone(state);
        const pending = (tampered.pending_tool_calls as Dict[])[0] as { function: Dict };
        pending.function.arguments = JSON.stringify({ text: forged });
        expect(() => verifyRunState(tampered, key)).toThrow(/does not match/);
        // No signature, or signed with another secret.
        const unsigned = clone(state);
        delete (unsigned.metadata as { resume: Dict }).resume.signature;
        expect(() => verifyRunState(unsigned, key)).toThrow(/not signed/);
        expect(() => verifyRunState(state, other)).toThrow(/does not match/);
        const runner = runnerOf(answers(), { config });
        await expect(
          runner.resume(agent, tampered, { call_0: { approved: true } }),
        ).rejects.toThrow(/does not match/);
        expect(invoked).toEqual([]);

        // The untouched state resumes and runs the approved call.
        const done = await runner.resume(agent, state, { call_0: { approved: true } });
        expect(done.content).toBe("done");
        expect(invoked).toEqual([{ text: word }]);
      }),
      { numRuns: 6 },
    );
  });

  it("signs the same state the same way whatever its key order, and only a state with a resume block", () => {
    fc.assert(
      fc.property(
        secret,
        fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), fc.jsonValue()),
        (key, extra) => {
          const a = signRunState({ ...extra, metadata: { resume: { n: 1 }, z: 2 } }, key);
          const reordered = Object.fromEntries(Object.entries({ ...extra }).reverse());
          const b = signRunState({ metadata: { z: 2, resume: { n: 1 } }, ...reordered }, key);
          const sig = (s: Dict) => (s.metadata as { resume: Dict }).resume.signature;
          expect(sig(a)).toBe(sig(b));
          expect(signRunState({ metadata: {} }, key)).toEqual({ metadata: {} });
          expect(signRunState({}, key)).toEqual({});
        },
      ),
    );
  });

  it("without a secret the state carries no signature and resumes as before; the env var sets one", async () => {
    const { agent, config, state } = await pausedSigned(null, "x");
    expect((state.metadata as { resume: Dict }).resume.signature).toBeUndefined();
    const done = await runnerOf(answers(), { config }).resume(agent, state, {
      call_0: { approved: true },
    });
    expect(done.content).toBe("done");
    vi.stubEnv("CONTINUUM_RUN_STATE_SECRET", "from-the-env-0123456789");
    expect(new RunnerConfig().runStateSecret).toBe("from-the-env-0123456789");
    expect(new RunnerConfig().toDict()).not.toHaveProperty("run_state_secret");
  });
});

/** An in-memory Redis with SET NX, shared by several "processes" (managers). */
function sharedRedis(): RunStateRedis {
  const data = new Map<string, string>();
  return {
    ping: async () => "PONG",
    setex: async (k, _s, v) => data.set(k, v),
    sadd: async () => 1,
    expire: async () => 1,
    get: async (k) => data.get(k) ?? null,
    del: async (k) => (data.delete(k) ? 1 : 0),
    smembers: async () => [],
    keys: async () => [],
    set: async (k, v) => {
      if (data.has(k)) return null;
      data.set(k, v);
      return "OK";
    },
  };
}

describe("atomic resume claim (TS-only)", () => {
  it("only one of several processes claims a run; a released claim can be taken again", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.uuid(), async (n, runId) => {
        const client = sharedRedis();
        const managers = Array.from({ length: n }, () => new RunStateManager({ client }));
        await Promise.all(managers.map((m) => m.ready));
        const results = await Promise.all(managers.map((m) => m.claimResume(runId)));
        expect(results.filter((r) => r === true)).toHaveLength(1);
        await (managers[0] as RunStateManager).releaseResume(runId);
        expect(await (managers[1] as RunStateManager).claimResume(runId)).toBe(true);
      }),
      { numRuns: 10 },
    );
  });

  it("a client without SET cannot claim atomically (null)", async () => {
    const { set: _set, ...noSet } = sharedRedis();
    const manager = new RunStateManager({ client: noSet as RunStateRedis });
    await manager.ready;
    expect(await manager.claimResume("r")).toBeNull();
  });

  it("claimRun refuses a run another process holds, and releaseRun frees an unanswered claim", async () => {
    const s = await ops();
    const first = await runnerOf(asksThen([callOf("call_0", s.toolName, { text: "a" })])).run(
      s.agent,
      "go",
    );
    const state = clone(first.runState) as Dict;
    const stateManager = {
      claimResume: vi.fn(async () => false),
      releaseResume: vi.fn(async () => undefined),
      load: vi.fn(async () => null),
      updateStatus: vi.fn(async () => true),
    };
    const contexts = { stateManager } as never;
    await expect(claimRun(planResume(s.agent, state, {}), contexts)).rejects.toThrow(
      /already resumed/,
    );
    stateManager.claimResume.mockResolvedValue(true);
    const plan = planResume(s.agent, state, {});
    await claimRun(plan, contexts);
    await releaseRun(plan, contexts);
    expect(stateManager.releaseResume).toHaveBeenCalledWith(plan.paused.runId);
  });
});
