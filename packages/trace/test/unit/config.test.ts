// TS-only: the DECISION_TRACE_* helpers read settings live and build the store once (spec 02 §3.3,
// §4.9). The Python tests that drive them through the run finalizer port with 01-WP4.
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  checkpointEnabled,
  getTraceStore,
  InMemoryTraceStore,
  isTraceEnabled,
  NullTraceStore,
  RedisTraceStore,
  traceDetail,
} from "../../src/index.js";

function override(values: Partial<typeof settings>): void {
  const saved = { ...settings };
  Object.assign(settings, values);
  getTraceStore.cacheClear();
  onTestFinished(() => {
    Object.assign(settings, saved);
    getTraceStore.cacheClear();
  });
}

describe("trace config", () => {
  it("reads the flags live", () => {
    override({});
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.constantFrom("off", "full"), (e, c, d) => {
        Object.assign(settings, { decisionTraceEnabled: e, decisionTraceCheckpoint: c });
        settings.decisionTraceDetail = d;
        expect([isTraceEnabled(), checkpointEnabled(), traceDetail()]).toEqual([e, c, d]);
      }),
    );
  });

  it("rejects an unknown detail with ValueError", () => {
    override({});
    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== "off" && s !== "full"),
        (d) => {
          (settings as { decisionTraceDetail: string }).decisionTraceDetail = d;
          expect(() => traceDetail()).toThrow(expect.objectContaining({ name: "ValueError" }));
        },
      ),
    );
  });

  it.each([
    ["memory", InMemoryTraceStore],
    ["null", NullTraceStore],
    ["redis", RedisTraceStore],
  ] as const)("getTraceStore builds %s once until cacheClear", (backend, cls) => {
    override({ decisionTraceStore: backend, decisionTraceTtlDays: 3 });
    const store = getTraceStore();
    expect(store).toBeInstanceOf(cls);
    expect(getTraceStore()).toBe(store);
    if (store instanceof RedisTraceStore) expect(store.ttlSeconds).toBe(3 * 24 * 3600);
    getTraceStore.cacheClear();
    expect(getTraceStore()).not.toBe(store);
  });
});
