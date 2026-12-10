// Ported from tests/unit/llm/test_dispatcher.py @ continuum 2.1.0 (fa2f7de)
//
// PriorityDispatcher and TwoLevelDispatcher. Key invariant: higher-priority calls are served before
// lower-priority ones when workers are saturated. A generated-priorities property checks the full
// service order (priority first, FIFO within a priority) on top of the Python examples.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PriorityDispatcher, TwoLevelDispatcher } from "../../src/dispatcher.js";

const sleep = (s: number): Promise<void> => new Promise((r) => setTimeout(r, s * 1000));

/** Simulate a slow LLM call that returns a tagged value. */
async function slowCall<T>(value: T, delay = 0.02): Promise<T> {
  await sleep(delay);
  return value;
}

const raise = (e: Error) => (): never => {
  throw e;
};

describe("TestPriorityDispatcher", () => {
  it("test_basic_dispatch_returns_result", async () => {
    const d = new PriorityDispatcher(2);
    await d.start();
    try {
      expect(await d.dispatch(() => slowCall("hello"), 5)).toBe("hello");
    } finally {
      await d.stop();
    }
  });

  it("test_higher_priority_served_first_under_load", async () => {
    const d = new PriorityDispatcher(1);
    await d.start();
    const order: string[] = [];
    const tagged = async (tag: string, delay = 0.05): Promise<string> => {
      await sleep(delay);
      order.push(tag);
      return tag;
    };
    try {
      const blocker = d.dispatch(() => tagged("blocker", 0.1), 5);
      await sleep(0.01);
      const low = d.dispatch(() => tagged("low"), 1);
      const high = d.dispatch(() => tagged("high"), 9);
      await Promise.all([blocker, low, high]);
    } finally {
      await d.stop();
    }
    expect(order.indexOf("high")).toBeLessThan(order.indexOf("low"));
  });

  it("test_fifo_within_same_priority", async () => {
    const d = new PriorityDispatcher(1);
    await d.start();
    const order: string[] = [];
    const tagged = async (tag: string): Promise<string> => {
      order.push(tag);
      return tag;
    };
    try {
      const blocker = d.dispatch(() => slowCall("blocker", 0.1), 5);
      await sleep(0.01);
      const t1 = d.dispatch(() => tagged("first"), 5);
      await sleep(0.001);
      const t2 = d.dispatch(() => tagged("second"), 5);
      await Promise.all([blocker, t1, t2]);
    } finally {
      await d.stop();
    }
    expect(order.indexOf("first")).toBeLessThan(order.indexOf("second"));
  });

  it("test_exception_propagated_to_caller", async () => {
    const d = new PriorityDispatcher(1);
    await d.start();
    try {
      await expect(d.dispatch(raise(new Error("boom")), 5)).rejects.toThrow("boom");
    } finally {
      await d.stop();
    }
  });

  it("test_auto_start_on_first_dispatch", async () => {
    const d = new PriorityDispatcher(2);
    try {
      expect(await d.dispatch(() => slowCall(42), 5)).toBe(42);
    } finally {
      await d.stop();
    }
  });

  it("test_stop_and_restart", async () => {
    const d = new PriorityDispatcher(1);
    await d.start();
    const result1 = await d.dispatch(() => slowCall("a"), 5);
    await d.stop();
    await d.start();
    const result2 = await d.dispatch(() => slowCall("b"), 5);
    await d.stop();
    expect(result1).toBe("a");
    expect(result2).toBe("b");
  });
});

describe("TestTwoLevelDispatcher", () => {
  it("test_basic_dispatch_returns_result", async () => {
    const d = new TwoLevelDispatcher(2);
    await d.start();
    try {
      expect(await d.dispatch(() => slowCall("hello"), 5, 5)).toBe("hello");
    } finally {
      await d.stop();
    }
  });

  it("test_stage_priority_dominates", async () => {
    const d = new TwoLevelDispatcher(1);
    await d.start();
    const order: string[] = [];
    const tagged = async (tag: string): Promise<string> => {
      order.push(tag);
      return tag;
    };
    try {
      const blocker = d.dispatch(() => slowCall("blocker", 0.1), 5, 5);
      await sleep(0.01);
      const lowStage = d.dispatch(() => tagged("low_stage"), 1, 10);
      const highStage = d.dispatch(() => tagged("high_stage"), 9, 1);
      await Promise.all([blocker, lowStage, highStage]);
    } finally {
      await d.stop();
    }
    expect(order.indexOf("high_stage")).toBeLessThan(order.indexOf("low_stage"));
  });

  it("test_request_priority_tiebreaks_same_stage", async () => {
    const d = new TwoLevelDispatcher(1);
    await d.start();
    const order: string[] = [];
    const tagged = async (tag: string): Promise<string> => {
      order.push(tag);
      return tag;
    };
    try {
      const blocker = d.dispatch(() => slowCall("blocker", 0.1), 5, 5);
      await sleep(0.01);
      const lowReq = d.dispatch(() => tagged("low_req"), 5, 1);
      const highReq = d.dispatch(() => tagged("high_req"), 5, 9);
      await Promise.all([blocker, lowReq, highReq]);
    } finally {
      await d.stop();
    }
    expect(order.indexOf("high_req")).toBeLessThan(order.indexOf("low_req"));
  });

  it("test_exception_propagated", async () => {
    const d = new TwoLevelDispatcher(1);
    await d.start();
    try {
      await expect(d.dispatch(raise(new RangeError("internal error")), 5, 5)).rejects.toThrow(
        "internal error",
      );
    } finally {
      await d.stop();
    }
  });

  it("test_auto_start_on_first_dispatch", async () => {
    const d = new TwoLevelDispatcher(1);
    const result = await d.dispatch(() => slowCall(99), 5, 5);
    await d.stop();
    expect(result).toBe(99);
  });
});

describe("properties", () => {
  /** Queue every call behind a blocker on one worker; return the order they ran in. */
  async function serviceOrder(keys: number[][], two: boolean): Promise<number[]> {
    const d = two ? new TwoLevelDispatcher(1) : new PriorityDispatcher(1);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const order: number[] = [];
    const blocker = d.dispatch(() => gate);
    await Promise.resolve();
    const calls = keys.map((k, i) => {
      const fn = async (): Promise<number> => {
        order.push(i);
        return i;
      };
      return two
        ? (d as TwoLevelDispatcher).dispatch(fn, k[0], k[1])
        : (d as PriorityDispatcher).dispatch(fn, k[0]);
    });
    release();
    expect(await Promise.all(calls)).toEqual(keys.map((_, i) => i));
    await blocker;
    await d.stop();
    return order;
  }

  const prio = fc.integer({ min: 1, max: 10 });
  const byKey =
    (keys: number[][]) =>
    (a: number, b: number): number => {
      for (let j = 0; j < (keys[a] as number[]).length; j++) {
        const diff = (keys[b] as number[])[j]! - (keys[a] as number[])[j]!;
        if (diff !== 0) return diff;
      }
      return a - b; // FIFO
    };

  it("PriorityDispatcher serves by priority, then FIFO", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          prio.map((p) => [p]),
          { maxLength: 12 },
        ),
        async (keys) => {
          const order = await serviceOrder(keys, false);
          expect(order).toEqual(keys.map((_, i) => i).sort(byKey(keys)));
        },
      ),
      { numRuns: 50 },
    );
  });

  it("TwoLevelDispatcher serves by stage, then request priority, then FIFO", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(prio, prio), { maxLength: 12 }), async (keys) => {
        const order = await serviceOrder(keys, true);
        expect(order).toEqual(keys.map((_, i) => i).sort(byKey(keys)));
      }),
      { numRuns: 50 },
    );
  });
});
