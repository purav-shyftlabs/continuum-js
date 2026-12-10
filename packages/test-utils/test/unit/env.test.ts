import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { chainText, hasLlmKey, skipOnApiError } from "../../src/env.js";

const KEYS = ["OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"] as const;
const API = /expired|api_key_invalid|invalid_argument|api key|renew/i;

describe("env", () => {
  it("hasLlmKey is true iff some provider key is non-empty", () => {
    fc.assert(
      fc.property(
        fc.tuple(...KEYS.map(() => fc.option(fc.string(), { nil: undefined }))),
        (vals) => {
          for (const [i, k] of KEYS.entries()) vi.stubEnv(k, vals[i]);
          expect(hasLlmKey()).toBe(vals.some(Boolean));
        },
      ),
    );
  });

  it("chainText contains every message along cause and AggregateError chains", () => {
    const tree: fc.Memo<Error> = fc.memo((n) =>
      n <= 1
        ? fc.string().map((m) => new Error(m))
        : fc.oneof(
            fc.tuple(fc.string(), tree(n - 1)).map(([m, c]) => new Error(m, { cause: c })),
            fc
              .tuple(fc.string(), fc.array(tree(n - 1), { maxLength: 3 }))
              .map(([m, es]) => new AggregateError(es, m)),
          ),
    );
    const messages = (e: unknown): string[] =>
      e instanceof Error
        ? [
            e.message,
            ...messages(e.cause),
            ...(e instanceof AggregateError ? e.errors.flatMap(messages) : []),
          ]
        : [];
    fc.assert(
      fc.property(tree(4), (e) => {
        const text = chainText(e);
        for (const m of messages(e)) expect(text).toContain(m);
      }),
    );
  });

  it("chainText terminates on cyclic causes", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const x = new Error(a);
        const y = new Error(b, { cause: x });
        x.cause = y;
        expect(chainText(x)).toContain(b);
      }),
    );
  });

  it("skipOnApiError skips iff the chain mentions an API-key problem, else rethrows", async () => {
    const word = fc.constantFrom(
      "expired",
      "API_KEY_INVALID",
      "invalid_argument",
      "Api Key",
      "renew",
    );
    const msg = fc.oneof(
      fc.tuple(fc.string(), word, fc.string()).map((p) => p.join("")),
      fc.string(),
    );
    await fc.assert(
      fc.asyncProperty(msg, fc.boolean(), async (m, nested) => {
        const err = nested ? new Error("outer", { cause: new Error(m) }) : new Error(m);
        const skip = vi.fn((): never => {
          throw new Error("skipped");
        });
        const run = skipOnApiError(async () => {
          throw err;
        });
        const thrown = await run({ skip } as never).catch((e: unknown) => e);
        if (API.test(m)) expect(skip).toHaveBeenCalledWith("API key issue (skipped): Error");
        else expect(thrown).toBe(err);
      }),
    );
  });
});
