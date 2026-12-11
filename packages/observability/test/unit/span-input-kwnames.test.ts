// TS-only: Python keyword parameters that a TS method takes in one trailing options object are
// captured under their Python names (`kwNames`), and object outputs serialize through the
// snake_case `toDict()` (pydantic's model_dump stand-in). Live objects holding secrets stay opaque.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _getFunctionInput, _serializeOutput, captureFunctionInput } from "../../src/decorators.js";
import { truncateData } from "../../src/trace-context.js";

type Dict = Record<string, unknown>;

const snake = fc.stringMatching(/^[a-z]{1,6}(_[a-z0-9]{1,6}){0,2}$/);
const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
const fn = (..._a: unknown[]) => undefined;

describe("kwNames", () => {
  it("keys follow argNames then kwNames; values from the camelCase key, else default, else null", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(snake, { minLength: 1, maxLength: 8, selector: camel }),
        fc.integer({ min: 0, max: 8 }),
        fc.func(fc.boolean()),
        fc.func(fc.boolean()),
        fc.jsonValue(),
        (names, split, given, defaulted, v) => {
          const n = Math.min(split, names.length);
          const argNames = names.slice(0, n);
          const kwNames = names.slice(n);
          const positional = argNames.map((a) => `pos-${a}`);
          const opts: Dict = {};
          const defaults: Dict = {};
          kwNames.forEach((k, i) => {
            if (given(i)) opts[camel(k)] = { v, k };
            if (defaulted(i)) defaults[k] = `default-${k}`;
          });
          const out = _getFunctionInput(
            fn,
            [...positional, opts],
            {},
            {
              argNames,
              kwNames,
              defaults,
            },
          );
          expect(Object.keys(out)).toEqual(names);
          for (const [i, a] of argNames.entries()) expect(out[a]).toBe(positional[i]);
          for (const k of kwNames) {
            const expected = camel(k) in opts ? opts[camel(k)] : k in defaults ? defaults[k] : null;
            expect(out[k]).toEqual(expected);
          }
        },
      ),
    );
  });

  it("a missing options object means every keyword falls back; more args than names fail", () => {
    fc.assert(
      fc.property(fc.uniqueArray(snake, { minLength: 1, maxLength: 5 }), (kwNames) => {
        const out = _getFunctionInput(fn, ["q"], {}, { argNames: ["query"], kwNames });
        expect(out).toEqual({ query: "q", ...Object.fromEntries(kwNames.map((k) => [k, null])) });
        // captureFunctionInput turns the bind error into "no input", as Python does.
        expect(captureFunctionInput(fn, ["q", {}, "extra"], { argNames: ["query"], kwNames })).toBe(
          null,
        );
      }),
    );
  });

  it("only own keys of the options object are read", () => {
    const opts = Object.create({ userId: "inherited" }) as Dict;
    const out = _getFunctionInput(fn, [opts], {}, { kwNames: ["user_id"] });
    expect(out).toEqual({ user_id: null });
  });
});

describe("_serializeOutput", () => {
  class Model {
    constructor(
      public sessionId: string,
      public messageCount: number,
    ) {}
    toDict(): Dict {
      return { session_id: this.sessionId, message_count: this.messageCount };
    }
  }

  it("prefers a zero-argument toDict (snake_case) over the camelCase fields", () => {
    fc.assert(
      fc.property(fc.string(), fc.nat(), (id, n) => {
        expect(_serializeOutput(new Model(id, n))).toEqual({ session_id: id, message_count: n });
        expect(_serializeOutput([new Model(id, n)])).toEqual([
          { session_id: id, message_count: n },
        ]);
      }),
    );
  });

  it("a throwing or argument-taking toDict falls back to the public fields", () => {
    class Broken {
      a = 1;
      _hidden = 2;
      toDict(): Dict {
        throw new Error("boom");
      }
    }
    class WithArg {
      b = 3;
      toDict(_x: unknown): Dict {
        return { wrong: true };
      }
    }
    expect(_serializeOutput(new Broken())).toMatchObject({ a: 1 });
    expect(_serializeOutput(new Broken())).not.toHaveProperty("_hidden");
    expect(_serializeOutput(new WithArg())).toEqual({ b: 3 });
  });
});

describe("secrets in span inputs", () => {
  it("an apiKey on a live object never reaches the captured input", () => {
    class LLMConfig {
      constructor(public apiKey: string) {}
    }
    class RunContext {
      langfuseTrace: unknown;
      constructor(secret: string) {
        this.langfuseTrace = { apiKey: secret, client: new LLMConfig(secret) };
      }
    }
    fc.assert(
      fc.property(fc.stringMatching(/^sk-[A-Za-z0-9]{20,40}$/), (secret) => {
        const input = captureFunctionInput(
          fn,
          [
            new LLMConfig(secret),
            { context: new RunContext(secret), config: new LLMConfig(secret) },
          ],
          { argNames: ["llm_config"], kwNames: ["context", "config"] },
        );
        expect(JSON.stringify(input)).not.toContain(secret);
        expect(JSON.stringify(truncateData(input))).not.toContain(secret);
      }),
    );
  });
});
