// TS-only: properties of LLMRateLimiter (spec 03 §3.8) on a manual clock, checked against a direct
// transcription of Python's _LLMRateLimiter.acquire.
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LLMRateLimiter, type RateLimiterClock } from "../../src/client-support.js";

function manualClock(): RateLimiterClock & { t: number; slept: number[] } {
  const clock = {
    t: 0,
    slept: [] as number[],
    now: () => clock.t,
    sleep: async (s: number) => {
      clock.slept.push(s);
      clock.t += s;
    },
  };
  return clock;
}

/** Python's algorithm, step by step: returns the tokens after each call and the waits. */
function model(rpm: number, gaps: number[]): { tokens: number[]; waits: number[] } {
  let tokens = rpm;
  let last: number | null = null;
  let t = 0;
  const out: number[] = [];
  const waits: number[] = [];
  for (const gap of gaps) {
    t += gap;
    if (last === null) {
      last = t;
      tokens -= 1;
    } else {
      const elapsed = t - last;
      last = t;
      tokens = Math.min(rpm, tokens + elapsed * (rpm / 60));
      if (tokens < 1) {
        const wait = (1 - tokens) * (60 / rpm);
        waits.push(wait);
        t += wait;
        tokens = 0;
      } else {
        tokens -= 1;
      }
    }
    out.push(tokens);
  }
  return { tokens: out, waits };
}

const rpmArb = fc.integer({ min: 1, max: 600 });
const gapsArb = fc.array(fc.double({ min: 0, max: 5, noNaN: true }), {
  minLength: 1,
  maxLength: 40,
});

describe("LLMRateLimiter", () => {
  it("matches Python's token bucket call by call", async () => {
    await fc.assert(
      fc.asyncProperty(rpmArb, gapsArb, async (rpm, gaps) => {
        const clock = manualClock();
        const rl = new LLMRateLimiter(rpm, clock);
        const seen: number[] = [];
        for (const gap of gaps) {
          clock.t += gap;
          await rl.acquire();
          seen.push(rl.tokens);
        }
        const expected = model(rpm, gaps);
        expect(seen).toEqual(expected.tokens);
        expect(clock.slept).toEqual(expected.waits);
      }),
      { numRuns: 60 },
    );
  });

  it("never holds more than rpm tokens and never goes negative after the first call", async () => {
    await fc.assert(
      fc.asyncProperty(rpmArb, gapsArb, async (rpm, gaps) => {
        const clock = manualClock();
        const rl = new LLMRateLimiter(rpm, clock);
        for (const gap of gaps) {
          clock.t += gap;
          await rl.acquire();
          expect(rl.tokens).toBeLessThanOrEqual(rpm);
          expect(rl.tokens).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 60 },
    );
  });

  it("serialises concurrent callers: one wait at a time, in call order", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 2, max: 20 }),
        async (rpm, n) => {
          const clock = manualClock();
          const rl = new LLMRateLimiter(rpm, clock);
          const order: number[] = [];
          await Promise.all(
            Array.from({ length: n }, (_, i) => rl.acquire().then(() => order.push(i))),
          );
          expect(order).toEqual([...Array(n).keys()]);
          // A burst at one instant waits exactly as the sequential model does.
          expect(clock.slept).toEqual(model(rpm, Array(n).fill(0)).waits);
          expect(clock.slept.length).toBeGreaterThanOrEqual(n > rpm ? 1 : 0);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("logs the wait with two decimals", async () => {
    const logs = captureLogs({ logger: "continuum.llm.client" });
    const clock = manualClock();
    const rl = new LLMRateLimiter(1, clock);
    await rl.acquire();
    await rl.acquire();
    expect(logs.text()).toEqual(["Rate limit reached, waiting 60.00s"]);
  });
});
