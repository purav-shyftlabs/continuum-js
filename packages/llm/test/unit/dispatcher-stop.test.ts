// TS-only: spec 03 section 5.3 `dispatcher-stop.test.ts`. Documents stop(): calls still queued when
// the workers stop stay pending (as in Python) and run once the dispatcher is started again; the
// call a worker is already running still settles its caller (JS cannot cancel it).
import { getLogger } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { PriorityDispatcher, TwoLevelDispatcher } from "../../src/dispatcher.js";

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

describe("dispatcher stop", () => {
  it.each([
    ["PriorityDispatcher", () => new PriorityDispatcher(1)],
    ["TwoLevelDispatcher", () => new TwoLevelDispatcher(1)],
  ])("%s: queued calls stay pending after stop and run after a restart", async (_, make) => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (n) => {
        const d = make();
        let release!: () => void;
        const running = d.dispatch(
          () => new Promise<string>((r) => (release = () => r("running"))),
        );
        await Promise.resolve();
        const settled: number[] = [];
        const queued = Array.from({ length: n }, (_, i) =>
          d.dispatch(async () => i).then((v) => settled.push(v)),
        );
        await d.stop();
        release();
        expect(await running).toBe("running");
        await tick();
        expect(settled).toEqual([]);
        await d.start();
        await Promise.all(queued);
        expect(settled.sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i));
        await d.stop();
      }),
      { numRuns: 10 },
    );
  });
});

describe("dispatcher queue-depth warning", () => {
  it("warns with Python's exact text only when the depth after the put exceeds 5", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 10 }), { maxLength: 10 }), async (ps) => {
        const warn = vi
          .spyOn(getLogger("continuum.llm.dispatcher"), "warning")
          .mockImplementation(() => {});
        const d = new PriorityDispatcher(1);
        let release!: () => void;
        const blocker = d.dispatch(() => new Promise<void>((r) => (release = r)));
        await tick(); // the worker has taken the blocker: the queue is empty again
        const calls = ps.map((p) => d.dispatch(async () => p, p));
        expect(warn.mock.calls).toEqual(
          ps.flatMap((p, i) =>
            i + 1 > 5 ? [["PriorityDispatcher queue depth=%s (priority=%s)", i + 1, p]] : [],
          ),
        );
        warn.mockRestore();
        release();
        await Promise.all([blocker, ...calls]);
        await d.stop();
      }),
      { numRuns: 20 },
    );
  });
});
