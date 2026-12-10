// TS-only: the interface contracts (spec 01 §4.13). Python ABCs become TS interfaces, checked at
// compile time with expectTypeOf; `isForkable` is the runtime check of the Forkable protocol.
import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type ContextService,
  type Forkable,
  type IContextService,
  type IMemoryService,
  type ISessionService,
  type IToolService,
  isForkable,
  type MemoryService,
  type SessionService,
  type ToolService,
} from "../../src/index.js";

describe("service contracts", () => {
  it("each service implements its interface", () => {
    expectTypeOf<ContextService>().toMatchTypeOf<IContextService>();
    expectTypeOf<MemoryService>().toMatchTypeOf<IMemoryService>();
    expectTypeOf<SessionService>().toMatchTypeOf<ISessionService>();
    expectTypeOf<ToolService>().toMatchTypeOf<IToolService>();
  });
});

describe("isForkable", () => {
  it("is true exactly for objects with a resumeFrom method", () => {
    fc.assert(
      fc.property(fc.anything(), fc.boolean(), (value, withMethod) => {
        const candidate = withMethod
          ? { value, resumeFrom: async () => ({}) }
          : { value, resumeFrom: value };
        expect(isForkable(candidate)).toBe(withMethod || typeof value === "function");
        expect(isForkable(value)).toBe(false);
      }),
      { numRuns: 50 },
    );
    expectTypeOf(isForkable).guards.toEqualTypeOf<Forkable>();
  });
});
