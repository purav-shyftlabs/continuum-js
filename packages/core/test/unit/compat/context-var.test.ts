import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ContextVar, ContextVarTokenError, LookupError } from "../../../src/index.js";

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("ContextVar", () => {
  it("get returns the default, or throws LookupError without one", () => {
    fc.assert(
      fc.property(fc.string(), fc.anything(), (name, d) => {
        expect(new ContextVar(name, { default: d }).get()).toBe(d);
        expect(() => new ContextVar(name).get()).toThrow(LookupError);
      }),
    );
  });

  it("run scopes the value to fn, including across awaits", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), fc.integer(), async (outer, inner) => {
        const v = new ContextVar("v", { default: outer });
        const seen = await v.run(inner, async () => {
          await tick();
          return v.get();
        });
        expect(seen).toBe(inner);
        expect(v.get()).toBe(outer);
      }),
      { numRuns: 20 },
    );
  });

  it("concurrent runs are isolated (Promise.all)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer(), { minLength: 2, maxLength: 8 }),
        async (vals) => {
          const v = new ContextVar<number>("v", { default: -1 });
          const got = await Promise.all(
            vals.map((x) =>
              v.run(x, async () => {
                await tick();
                v.set(x * 2);
                await tick();
                return v.get();
              }),
            ),
          );
          expect(got).toEqual(vals.map((x) => x * 2));
        },
      ),
      { numRuns: 10 },
    );
  });

  it("set/reset restores the previous value, once, in the same context", () => {
    fc.assert(
      fc.property(fc.array(fc.integer(), { minLength: 1, maxLength: 6 }), (vals) => {
        const v = new ContextVar<number>("v", { default: 0 });
        const other = new ContextVar<string>("o", { default: "" });
        v.run(0, () => {
          const tokens = vals.map((x) => {
            other.set(String(x)); // setting another variable keeps the same context
            return v.set(x);
          });
          expect(v.get()).toBe(vals.at(-1));
          for (const t of tokens.reverse()) v.reset(t);
          expect(v.get()).toBe(0);
          expect(() => v.reset(tokens[0]!)).toThrow("Token has already been used once");
        });
      }),
    );
  });

  it("reset with a token from another context or variable throws ContextVarTokenError", () => {
    const v = new ContextVar<number>("v", { default: 0 });
    const w = new ContextVar<number>("w", { default: 0 });
    fc.assert(
      fc.property(fc.integer(), (x) => {
        const token = v.run(x, () => v.set(x + 1));
        expect(() => v.run(x, () => v.reset(token))).toThrow(ContextVarTokenError);
        const wt = w.run(x, () => w.set(x));
        expect(() => v.reset(wt as never)).toThrow(ContextVarTokenError);
      }),
    );
  });

  it("falls back to a synchronous stack (with one warning) without AsyncLocalStorage", async () => {
    const original = process.getBuiltinModule;
    Object.defineProperty(process, "getBuiltinModule", { value: undefined, configurable: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.resetModules();
      const mod = await import("../../../src/compat/context-var.js");
      const v = new mod.ContextVar<number>("v", { default: 0 });
      fc.assert(fc.property(fc.integer(), (x) => v.run(x, () => v.get()) === x && v.get() === 0));
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, "getBuiltinModule", { value: original, configurable: true });
      vi.resetModules();
    }
  });
});
