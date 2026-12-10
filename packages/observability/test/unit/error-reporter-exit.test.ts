// Ported from tests/unit/observability/test_error_reporter_exit.py @ continuum 2.1.0 (fa2f7de)
//
// The exit flush must be bounded: a provider flush that never settles (Langfuse upload queue that
// cannot drain) must not hold the exit. Fake timers stand in for the real 60 s sleep; flush delays
// and thrown values are generated.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as er from "../../src/error-reporter.js";

const LIMIT_MS = er._CLEANUP_FLUSH_TIMEOUT_SECONDS * 1000;

describe("TestBoundedExitFlush", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("test_cleanup_returns_when_flush_blocks_forever", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: LIMIT_MS + 1, max: 10 * LIMIT_MS }), async (blockMs) => {
        // blockMs only bounds how long this test waits; the flush itself never settles
        vi.spyOn(er.internals, "flushErrors").mockReturnValue(new Promise<void>(() => {}));
        let done = false;
        void er._cleanup().then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toBe(true);
        expect(LIMIT_MS).toBeLessThan(blockMs);
      }),
      { numRuns: 20 },
    );
  });

  it("test_cleanup_fast_when_flush_is_fast", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 900 }), async (flushMs) => {
        vi.spyOn(er.internals, "flushErrors").mockImplementation(
          () => new Promise<void>((resolve) => setTimeout(resolve, flushMs)),
        );
        let done = false;
        void er._cleanup().then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(flushMs);
        expect(done).toBe(true); // < 1 s, and no wait for the timeout
        expect(vi.getTimerCount()).toBe(0); // the timeout timer is cleared
      }),
      { numRuns: 20 },
    );
  });

  it("test_cleanup_swallows_flush_exceptions", async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.boolean(), async (thrown, sync) => {
        vi.spyOn(er.internals, "flushErrors").mockImplementation(() => {
          if (sync) throw thrown;
          return Promise.reject(thrown);
        });
        await expect(er._cleanup()).resolves.toBeUndefined(); // must not raise
      }),
      { numRuns: 30 },
    );
  });
});
