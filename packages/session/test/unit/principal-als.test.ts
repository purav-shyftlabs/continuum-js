// TS-only: the principal over AsyncLocalStorage (spec 05 section 4.2): concurrent bindPrincipal
// calls are isolated, and setPrincipal/resetPrincipal restore the previous value.
import { setTimeout as sleep } from "node:timers/promises";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bindPrincipal, getPrincipal, resetPrincipal, setPrincipal } from "../../src/index.js";

const principal = fc.option(fc.string({ minLength: 1, maxLength: 20 }));

describe("principal ALS", () => {
  it("concurrent bindPrincipal calls never observe each other", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(principal, fc.nat(5), fc.nat(5)), { minLength: 1, maxLength: 12 }),
        async (calls) => {
          const seen = await Promise.all(
            calls.map(([p, before, after]) =>
              bindPrincipal(p, async () => {
                await sleep(before);
                const first = getPrincipal();
                await sleep(after);
                return [first, getPrincipal()];
              }),
            ),
          );
          expect(seen).toEqual(calls.map(([p]) => [p, p]));
          expect(getPrincipal()).toBeNull();
        },
      ),
      { numRuns: 20 },
    );
  });

  it("bindPrincipal returns the callback's result", () => {
    fc.assert(
      fc.property(principal, fc.anything(), (p, value) => {
        expect(bindPrincipal(p, () => value)).toBe(value);
      }),
    );
  });

  it("setPrincipal / resetPrincipal restore every previous value in LIFO order", async () => {
    await fc.assert(
      fc.asyncProperty(
        principal,
        fc.array(principal, { minLength: 1, maxLength: 8 }),
        async (outer, stack) =>
          // A fresh context per run, so enterWith never leaks into the next run.
          bindPrincipal(outer, async () => {
            const tokens = stack.map((p) => {
              const t = setPrincipal(p);
              expect(getPrincipal()).toBe(p);
              return t;
            });
            await sleep(0); // the binding survives an await
            expect(getPrincipal()).toBe(stack.at(-1));
            for (let i = tokens.length - 1; i >= 0; i--) {
              resetPrincipal(tokens[i] as (typeof tokens)[number]);
              expect(getPrincipal()).toBe(i > 0 ? stack[i - 1] : outer);
            }
          }),
      ),
      { numRuns: 30 },
    );
  });

  it("a token cannot be reset twice or from another context", () => {
    bindPrincipal("a", () => {
      const token = setPrincipal("b");
      expect(() => bindPrincipal("c", () => resetPrincipal(token))).toThrow();
      resetPrincipal(token);
      expect(() => resetPrincipal(token)).toThrow();
      expect(getPrincipal()).toBe("a");
    });
  });
});
