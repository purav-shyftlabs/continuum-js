// TS-only: observe / traceTool / ObservationContext semantics (spec 06 §3.6, §4.4, §5.3). The span
// client is a recording fake set as the trace client; names, payloads and errors are generated.
import { ModelAccessDeniedError, pyStr } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _isMethod,
  _serializeOutput,
  observe,
  setObserveEnabled,
  traceTool,
} from "../../src/decorators.js";
import { ObservationContext } from "../../src/decorators-context.js";
import * as er from "../../src/error-reporter.js";
import * as tc from "../../src/trace-context.js";
import { type Body, underTrace, word } from "./decorators-fakes.js";

const value = fc.oneof(word, fc.integer(), fc.boolean());
const runs = { numRuns: 20 };

afterEach(() => setObserveEnabled(true));

describe("observe", () => {
  it("sync: one span with the name, captured input and serialized output; context restored", () => {
    fc.assert(
      fc.property(fc.option(word, { nil: undefined }), value, value, (name, a, b) =>
        underTrace((root) => {
          let inside: string | null = null;
          function work(x: unknown, y: unknown) {
            inside = tc.getCurrentSpanId();
            return { x, y };
          }
          const before = tc.getCurrentSpanId();
          const out = observe({ name, argNames: ["a", "b"] })(work)(a, b);
          expect(out).toEqual({ x: a, y: b });
          const [span] = root.children;
          expect(root.children).toHaveLength(1);
          expect(span?.body).toMatchObject({
            name: name || "work",
            input: { a, b },
            level: "DEFAULT",
          });
          expect(inside).toBe(span?.body.id);
          expect(span?.ends[0]).toMatchObject({ output: { x: a, y: b }, level: "DEFAULT" });
          expect(tc.getCurrentSpanId()).toBe(before);
        }),
      ),
      runs,
    );
  });

  it("async: the span stays open across await and the output is the resolved value", async () => {
    await fc.assert(
      fc.asyncProperty(word, value, async (name, v) => {
        await underTrace(async (root) => {
          const fn = observe({ name })(async (x: unknown) => {
            await Promise.resolve();
            expect(root.children[0]?.ends).toHaveLength(0);
            return x;
          });
          await expect(fn(v)).resolves.toBe(v);
          expect(root.children[0]?.body).toMatchObject({ name, input: { args: [v] } });
          expect(root.children[0]?.ends[0]?.output).toBe(v);
          expect(tc.getCurrentSpanId()).toBeNull();
        });
      }),
      runs,
    );
  });

  it("Promise-returning sync function: span ends on settle, caller context restored at once", async () => {
    await fc.assert(
      fc.asyncProperty(word, value, async (name, v) => {
        await underTrace(async (root) => {
          const fn = observe({ name })((x: unknown) => Promise.resolve(x));
          const pending = fn(v);
          expect(tc.getCurrentSpanId()).toBeNull();
          await expect(pending).resolves.toBe(v);
          expect(root.children[0]?.ends[0]?.output).toBe(v);
        });
      }),
      runs,
    );
  });

  it("sync generator: span open for the whole iteration, output is every item", () => {
    fc.assert(
      fc.property(word, fc.array(value, { minLength: 1, maxLength: 5 }), (name, items) =>
        underTrace((root) => {
          const gen = observe({ name })(function* () {
            yield* items;
          });
          const it = gen();
          it.next();
          expect(root.children[0]?.ends).toHaveLength(0);
          expect([...it]).toEqual(items.slice(1));
          expect(root.children[0]?.ends[0]?.output).toEqual(items);
          expect(tc.getCurrentSpanId()).toBeNull();
        }),
      ),
      runs,
    );
  });

  it("async generator: inner code sees the span, the consumer context never changes", async () => {
    await fc.assert(
      fc.asyncProperty(
        word,
        fc.array(value, { minLength: 1, maxLength: 5 }),
        async (name, items) => {
          await underTrace(async (root) => {
            const seen: (string | null)[] = [];
            const gen = observe({ name })(async function* () {
              for (const item of items) {
                await Promise.resolve();
                seen.push(tc.getCurrentSpanId());
                yield item;
              }
            });
            const got: unknown[] = [];
            for await (const item of gen()) {
              expect(tc.getCurrentSpanId()).toBeNull();
              got.push(item);
            }
            const span = root.children[0];
            expect(got).toEqual(items);
            expect(new Set(seen)).toEqual(new Set([span?.body.id]));
            expect(span?.ends[0]?.output).toEqual(items);
            expect(tc.getCurrentSpanId()).toBeNull();
          });
        },
      ),
      runs,
    );
  });

  it("an error is flagged ERROR and reported; a policy denial is a WARNING and is not", async () => {
    await fc.assert(
      fc.asyncProperty(word, word, fc.boolean(), async (name, msg, denied) => {
        const rep = vi.spyOn(er, "reportError").mockImplementation(() => {});
        await underTrace(async (root, traceId) => {
          const error = denied
            ? new ModelAccessDeniedError({ model: msg, policyName: name })
            : new RangeError(msg);
          const fn = observe({ name })(async () => {
            throw error;
          });
          await expect(fn()).rejects.toBe(error);
          const end = root.children[0]?.ends[0];
          expect(end?.metadata).toMatchObject({ error_type: error.name });
          if (denied) {
            expect(end).toMatchObject({ level: "WARNING", statusMessage: null });
            expect(end?.metadata).toMatchObject({ policy_denied: true, denial: pyStr(error) });
            expect(rep).not.toHaveBeenCalled();
          } else {
            expect(end).toMatchObject({ level: "ERROR", statusMessage: msg });
            expect(rep).toHaveBeenCalledWith(error, {
              context: `observe.${name}`,
              trace_id: traceId,
            });
          }
        });
        rep.mockRestore();
      }),
      runs,
    );
  });

  it("method-decorator form keeps the receiver as `this`, outside the captured input", () => {
    fc.assert(
      fc.property(word, value, (prefix, v) =>
        underTrace((root) => {
          class Service {
            constructor(readonly prefix: string) {}
            call(x: unknown): string {
              return `${this.prefix}:${String(x)}`;
            }
          }
          type Call = Service["call"];
          const decorate: (m: Call, c: ClassMethodDecoratorContext<Service, Call>) => Call =
            observe({ argNames: ["x"] });
          const ctx = { kind: "method", name: "call" } as ClassMethodDecoratorContext<
            Service,
            Call
          >;
          Service.prototype.call = decorate(Service.prototype.call, ctx);
          expect(new Service(prefix).call(v)).toBe(`${prefix}:${String(v)}`);
          expect(Service.prototype.call.name).toBe("call");
          expect(root.children[0]?.body).toMatchObject({ name: "call", input: { x: v } });
        }),
      ),
      runs,
    );
  });

  it("setObserveEnabled(false) makes new wrappers the identity", () => {
    fc.assert(
      fc.property(word, (name) => {
        const fn = (x: number) => x + 1;
        setObserveEnabled(false);
        expect(observe({ name })(fn)).toBe(fn);
        expect(traceTool({ name })(fn)).toBe(fn);
        setObserveEnabled(true);
        expect(observe({ name })(fn)).not.toBe(fn);
      }),
      runs,
    );
  });
});

describe("traceTool", () => {
  it("is observe with {tool_type, ...metadata} at DEFAULT level", () => {
    fc.assert(
      fc.property(word, word, fc.dictionary(word, word, { maxKeys: 3 }), (name, toolType, md) =>
        underTrace((root) => {
          traceTool({ name, toolType, metadata: md })(() => null)();
          expect(root.children[0]?.body).toMatchObject({
            name,
            level: "DEFAULT",
            metadata: { tool_type: toolType, ...md },
          });
        }),
      ),
      runs,
    );
  });
});

describe("helpers", () => {
  it("_isMethod: more than one qualname part and the owner is not <locals>", () => {
    fc.assert(
      fc.property(fc.array(word, { maxLength: 3 }), word, fc.boolean(), (outer, fn, local) => {
        const parts = [...outer, ...(local ? ["<locals>"] : []), fn];
        expect(_isMethod(parts.join("."))).toBe(parts.length > 1 && !local);
      }),
      runs,
    );
  });

  it("_serializeOutput: lists cap at 100, dicts at 50, class instances drop _private, toJSON wins", () => {
    fc.assert(
      fc.property(fc.array(word, { maxLength: 150 }), fc.integer({ min: 0, max: 80 }), (xs, n) => {
        expect(_serializeOutput(xs)).toEqual(xs.slice(0, 100));
        const dict = Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
        expect(Object.keys(_serializeOutput(dict) as Body)).toHaveLength(Math.min(n, 50));
        class Model {
          _hidden = xs;
          shown = n;
        }
        expect(_serializeOutput(new Model())).toEqual({ shown: n });
        expect(
          _serializeOutput(
            new (class {
              toJSON = () => n;
            })(),
          ),
        ).toBe(n);
        expect(_serializeOutput(null)).toBeNull();
      }),
      runs,
    );
  });
});

describe("ObservationContext", () => {
  it("enter creates a child of the current trace; exit ends it with output and metadata", () => {
    fc.assert(
      fc.property(word, value, fc.dictionary(word, word, { maxKeys: 3 }), (name, out, md) =>
        underTrace((root) => {
          const ctx = new ObservationContext(name).enter();
          ctx.setInput(out);
          ctx.addMetadata(md);
          ctx.setOutput(out);
          ctx.exit();
          const span = root.children[0];
          expect(span?.body).toMatchObject({ name, input: null });
          expect(span?.updates).toEqual([
            expect.objectContaining({ input: out }),
            expect.objectContaining({ metadata: md }),
          ]);
          expect(span?.ends[0]).toMatchObject({ output: out, metadata: md });
        }),
      ),
      runs,
    );
  });

  it("exit with an error ends at ERROR with status_message and error_type", () => {
    fc.assert(
      fc.property(word, word, (name, msg) =>
        underTrace((root) => {
          const error = new TypeError(msg);
          expect(() =>
            new ObservationContext(name).run(() => {
              throw error;
            }),
          ).toThrow(error);
          expect(root.children[0]?.ends[0]).toMatchObject({
            level: "ERROR",
            statusMessage: msg,
            metadata: { error_type: "TypeError" },
          });
        }),
      ),
      runs,
    );
  });

  it("without a trace context nothing is created", () => {
    fc.assert(
      fc.property(word, (name) =>
        tc.forkTraceContext(() => {
          tc.clearTraceContext();
          const ctx = new ObservationContext(name).enter();
          ctx.setError(new Error(name));
          ctx.exit();
          expect(ctx._span).toBeNull();
          expect(ctx._metadata).toMatchObject({ error: name, error_type: "Error" });
        }),
      ),
      runs,
    );
  });
});
