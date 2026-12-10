import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FakeRunner, type RecorderLike, type RunContextLike } from "../../src/fakes/fake-runner.js";

function recorder() {
  const steps: { agent: string; output: string }[] = [];
  const r: RecorderLike = {
    trace: steps,
    recordLlmCall: (agent, _turn, { output }) => String(steps.push({ agent, output })),
  };
  return { r, steps };
}

const names = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 6 });

describe("FakeRunner", () => {
  it("records one step per run and answers from responses or the default", async () => {
    await fc.assert(
      fc.asyncProperty(
        names,
        fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), fc.string()),
        async (agents, responses) => {
          const { r, steps } = recorder();
          const runner = new FakeRunner({ makeRecorder: () => r, responses });
          const ctx: RunContextLike = { runId: "run", recorder: null };
          expect(runner.ensureRecorder(ctx, null)).toBe(true);
          expect(runner.ensureRecorder(ctx, null)).toBe(false); // no-op once installed
          for (const name of agents) {
            const res = await runner.run({ agent: { name }, input: "q", context: ctx });
            expect(res.content).toBe(responses[name] ?? `${name} output`);
            expect(res.agentName).toBe(name);
          }
          expect(steps.map((s) => s.agent)).toEqual(agents);
          expect(runner.runs).toEqual(agents);
          await runner.persistDecisionTrace(ctx, null);
          expect(runner.persisted.trace).toBe(steps);
        },
      ),
    );
  });

  it("replaceRecorder always installs; no makeRecorder never does; failOnStage throws there", async () => {
    await fc.assert(
      fc.asyncProperty(names, fc.nat(5), async (agents, fail) => {
        const ctx: RunContextLike = { runId: "run", recorder: recorder().r };
        expect(new FakeRunner().ensureRecorder(ctx, null)).toBe(false);
        const fresh = recorder().r;
        expect(
          new FakeRunner({ makeRecorder: () => fresh, replaceRecorder: true }).ensureRecorder(
            ctx,
            null,
          ),
        ).toBe(true);
        expect(ctx.recorder).toBe(fresh);
        const runner = new FakeRunner({ failOnStage: fail });
        for (const [i, name] of agents.entries()) {
          const p = runner.run({ agent: { name }, input: "q", context: ctx });
          if (i === fail) await expect(p).rejects.toThrow(`stage ${fail}`);
          else await expect(p).resolves.toMatchObject({ agentName: name });
        }
      }),
    );
  });
});
