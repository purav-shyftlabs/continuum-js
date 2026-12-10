// TS-only: spec 06 §4.1 async-context contract for createContextVar (no Python original).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ContextVarTokenError, createContextVar } from "../../src/index.js";

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const val = fc.oneof(fc.string(), fc.integer(), fc.constant(null));

describe("createContextVar", () => {
  it("get falls back to the default; name is kept", () => {
    fc.assert(
      fc.property(fc.string(), val, (name, d) => {
        const v = createContextVar(name, d);
        expect(v.name).toBe(name);
        expect(v.get()).toBe(d);
      }),
    );
  });

  it("set/reset unwinds a stack of values back to the default", () => {
    fc.assert(
      fc.property(val, fc.array(val, { maxLength: 8 }), (d, vals) => {
        const v = createContextVar<unknown>("v", d);
        v.run(d, () => {
          const tokens = vals.map((x) => {
            const t = v.set(x);
            expect(v.get()).toBe(x);
            return t;
          });
          for (let i = tokens.length - 1; i >= 0; i--) {
            v.reset(tokens[i] as (typeof tokens)[number]);
            expect(v.get()).toBe(i === 0 ? d : vals[i - 1]);
          }
        });
      }),
    );
  });

  it("reusing a token throws", () => {
    fc.assert(
      fc.property(val, val, (d, x) => {
        const v = createContextVar<unknown>("v", d);
        v.run(d, () => {
          const t = v.set(x);
          v.reset(t);
          expect(() => v.reset(t)).toThrow(
            new ContextVarTokenError("Token has already been used once"),
          );
        });
      }),
    );
  });

  it("run scopes a value and restores the outer one", () => {
    fc.assert(
      fc.property(val, val, (d, x) => {
        const v = createContextVar<unknown>("v", d);
        expect(v.run(x, () => v.get())).toBe(x);
        expect(v.get()).toBe(d);
      }),
    );
  });

  it("a set stays visible after awaits in the same flow, and from a callee's synchronous part", async () => {
    await fc.assert(
      fc.asyncProperty(val, val, val, async (d, a, b) => {
        const v = createContextVar<unknown>("v", d);
        const callee = async (): Promise<void> => {
          v.set(b); // before the callee's first await: same as Python's same-Task visibility
          await tick();
        };
        await v.run(d, async () => {
          v.set(a);
          await tick();
          expect(v.get()).toBe(a);
          await callee();
          expect(v.get()).toBe(b);
        });
      }),
      { numRuns: 20 },
    );
  });

  it("children started concurrently get a copy: their sets never leak to the parent or siblings", async () => {
    await fc.assert(
      fc.asyncProperty(
        val,
        fc.uniqueArray(fc.integer(), { minLength: 1, maxLength: 6 }),
        async (parent, xs) => {
          const v = createContextVar<unknown>("v", null);
          await v.run(parent, async () => {
            const seen = await Promise.all(
              xs.map((x) =>
                v.run(v.get(), async () => {
                  expect(v.get()).toBe(parent); // inherited
                  v.set(x);
                  await tick();
                  return v.get();
                }),
              ),
            );
            expect(seen).toEqual(xs);
            expect(v.get()).toBe(parent);
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("two vars with the same name are independent", () => {
    fc.assert(
      fc.property(fc.string(), val, val, (name, x, y) => {
        const a = createContextVar<unknown>(name, null);
        const b = createContextVar<unknown>(name, null);
        a.run(x, () => b.run(y, () => expect([a.get(), b.get()]).toEqual([x, y])));
      }),
    );
  });
});
