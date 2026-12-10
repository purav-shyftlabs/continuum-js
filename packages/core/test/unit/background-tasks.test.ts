// Ported from tests/unit/test_background_task_registry.py @ continuum 2.1.0 (fa2f7de)
// test_spawn_without_running_loop_returns_none is N/A (JS always has an event loop; spec 06 §4.6).
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BackgroundTaskRegistry, logger } from "../../src/background-tasks.js";

const makeRegistry = (): BackgroundTaskRegistry => new BackgroundTaskRegistry("test");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function appendAfter(out: number[], value: number, delayMs: number): Promise<void> {
  await sleep(delayMs);
  out.push(value);
}

describe("TestSpawn", () => {
  it("test_spawned_task_runs_to_completion", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), async (v) => {
        const reg = makeRegistry();
        const out: number[] = [];
        reg.spawn(appendAfter(out, v, 0));
        await reg.drain(1.0);
        expect(out).toEqual([v]);
      }),
      { numRuns: 20 },
    );
  });

  it("test_reference_held_while_running_then_released", async () => {
    const reg = makeRegistry();
    reg.spawn(() => sleep(50));
    expect(reg.size).toBe(1);
    expect(reg.pendingCount).toBe(1);
    await reg.drain(1.0);
    expect(reg.size).toBe(0);
  });

  it("test_multiple_tasks_all_complete", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 15 }), { maxLength: 8 }),
        async (delays) => {
          const reg = makeRegistry();
          const out: number[] = [];
          for (const [i, d] of delays.entries()) reg.spawn(appendAfter(out, i, d));
          expect(reg.size).toBe(delays.length);
          await reg.drain(1.0);
          expect([...out].sort((a, b) => a - b)).toEqual(delays.map((_, i) => i));
          expect(reg.size).toBe(0);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("test_exception_in_task_is_isolated", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string(),
        fc.string({ minLength: 1 }),
        fc.boolean(),
        async (msg, label, sync) => {
          const log = vi.spyOn(logger, "error").mockImplementation(() => {});
          const reg = makeRegistry();
          const work = sync
            ? () => {
                throw new Error(msg);
              }
            : async () => {
                throw new Error(msg);
              };
          reg.spawn(work, { label });
          await reg.drain(1.0); // does not raise
          expect(reg.size).toBe(0);
          expect(log).toHaveBeenCalledWith(
            "BackgroundTaskRegistry[%s]: task %s failed: %s",
            "test",
            label,
            expect.objectContaining({ message: msg }),
            expect.objectContaining({
              options: { excInfo: expect.objectContaining({ message: msg }) },
            }),
          );
          log.mockRestore();
        },
      ),
      { numRuns: 20 },
    );
  });

  it("spawn never returns null (JS analogue of test_spawn_without_running_loop_returns_none)", () => {
    const reg = makeRegistry();
    expect(reg.spawn(Promise.resolve())).not.toBeNull();
    expect(reg.spawn(() => Promise.resolve())).not.toBeNull();
  });

  it("waitUntil receives every spawned task", async () => {
    const waitUntil = vi.fn();
    const reg = new BackgroundTaskRegistry("edge", { waitUntil });
    reg.spawn(() => sleep(1));
    reg.spawn(Promise.reject(new Error("x")).catch(() => {}));
    expect(waitUntil).toHaveBeenCalledTimes(2);
    await Promise.all(waitUntil.mock.calls.map(([p]) => p));
    expect(reg.size).toBe(0);
  });
});

describe("TestDrain", () => {
  it("test_drain_waits_for_inflight_work", async () => {
    const reg = makeRegistry();
    const flag = { done: false };
    reg.spawn(async () => {
      await sleep(50);
      flag.done = true;
    });
    await reg.drain(1.0);
    expect(flag.done).toBe(true);
  });

  it("test_drain_with_no_tasks_is_noop", async () => {
    const log = vi.spyOn(logger, "log");
    await makeRegistry().drain(1.0);
    expect(log).not.toHaveBeenCalled();
  });

  it("test_drain_respects_timeout_on_stuck_task", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (n) => {
        const log = vi.spyOn(logger, "warning").mockImplementation(() => {});
        const reg = makeRegistry();
        const release: (() => void)[] = [];
        for (let i = 0; i < n; i++) {
          const stuck = reg.spawn(new Promise<void>((r) => release.push(r)));
          expect(stuck).not.toBeNull();
        }
        await reg.drain(0.02); // returns despite the tasks still running
        expect(reg.size).toBe(n);
        expect(log).toHaveBeenCalledWith(
          "BackgroundTaskRegistry[%s]: %d task(s) did not finish within %ss",
          "test",
          n,
          0.02,
        );
        for (const r of release) r();
        await reg.drain();
        log.mockRestore();
      }),
      { numRuns: 5 },
    );
  });
});
