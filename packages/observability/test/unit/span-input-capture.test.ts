// Ported from tests/unit/observability/test_span_input_capture.py @ continuum 2.1.0 (fa2f7de)
// TestTruncateDataReturnsWhatItMeasured (06-WP4) and TestGetFunctionInputDropsSelf (06-WP5; JS has
// no inspect.signature, so parameter names come from `argNames`, spec 06 §4.4). Each example becomes a property over generated payloads; JS has no tuple
// keys, so the unencodable case uses a circular reference (spec 06 §3.2).
import { pyDeepEqual, pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { _getFunctionInput, internals, observe } from "../../src/decorators.js";
import { MAX_TRACE_DATA_SIZE, truncateData } from "../../src/trace-context.js";

/** Stand-in for a heavy runtime object; self-referential on purpose. */
class Live {
  peer: Live;
  constructor(public payload = "x") {
    this.peer = this;
  }
}

const key = fc.string({ maxLength: 8 });
const small = fc.jsonValue({ maxDepth: 3 });
const runs = { numRuns: 50 };

/** Plain JSON.stringify must accept it (the backend's check), and no Live survives. */
function inert(v: unknown): void {
  expect(() => JSON.stringify(v)).not.toThrow();
  const walk = (x: unknown): void => {
    expect(x).not.toBeInstanceOf(Live);
    if (x && typeof x === "object") for (const y of Object.values(x)) walk(y);
  };
  walk(v);
}

const word = fc.string({ minLength: 1, maxLength: 12 });

describe("TestGetFunctionInputDropsSelf", () => {
  it("test_self_is_not_captured_from_a_bound_method", () => {
    class Service {
      handle(_jobId: string, _retries = 0): void {}
    }
    fc.assert(
      fc.property(word, fc.option(fc.nat(), { nil: undefined }), (jobId, retries) => {
        const args =
          retries === undefined ? [new Service(), jobId] : [new Service(), jobId, retries];
        const captured = _getFunctionInput(
          Service.prototype.handle,
          args,
          {},
          {
            argNames: ["self", "job_id", "retries"],
            defaults: { retries: 0 },
            isMethod: true,
          },
        );
        expect(captured).not.toHaveProperty("self");
        expect(captured).toEqual({ job_id: jobId, retries: retries ?? 0 });
      }),
      runs,
    );
  });

  it("test_cls_is_not_captured_from_a_classmethod", () => {
    // biome-ignore lint/complexity/noStaticOnlyClass: mirrors the Python class with a classmethod
    class Service {
      static build(_name: string): void {}
    }
    fc.assert(
      fc.property(word, (name) => {
        const captured = _getFunctionInput(
          Service.build,
          [Service, name],
          {},
          {
            argNames: ["cls", "name"],
            isMethod: true,
          },
        );
        expect(captured).not.toHaveProperty("cls");
        expect(captured).toEqual({ name });
      }),
      runs,
    );
  });

  it("test_plain_function_arguments_are_untouched", () => {
    // The fix keys on the receiver position, not on the name.
    function transform(_self: unknown, _data: unknown): void {}
    fc.assert(
      fc.property(fc.constantFrom("self", "cls"), word, small, (first, receiver, data) => {
        const captured = _getFunctionInput(
          transform,
          [receiver, data],
          {},
          {
            argNames: [first, "data"],
          },
        );
        expect(captured).toEqual({ [first]: receiver, data });
      }),
      runs,
    );
  });

  it("test_decorated_method_puts_no_self_on_the_span", () => {
    fc.assert(
      fc.property(word, (jobId) => {
        const seen: Record<string, unknown> = {};
        const original = internals._getFunctionInput;
        const spy = vi.spyOn(internals, "_getFunctionInput").mockImplementation((...a) => {
          const result = original(...a);
          Object.assign(seen, result);
          return result;
        });
        class Service {
          registry = { tool: "definition" };
          call(_jobId: string): string {
            return "done";
          }
        }
        // The test transformer (oxc) cannot lower `@decorator` syntax, so apply the method
        // decorator the way TS does: (method, ClassMethodDecoratorContext) => replacement.
        type Call = Service["call"];
        const decorate: (v: Call, c: ClassMethodDecoratorContext<Service, Call>) => Call = observe({
          name: "svc_call",
          captureInput: true,
          argNames: ["job_id"],
        });
        const ctx = { kind: "method", name: "call" } as ClassMethodDecoratorContext<Service, Call>;
        Service.prototype.call = decorate(Service.prototype.call, ctx);
        try {
          expect(new Service().call(jobId)).toBe("done");
        } finally {
          spy.mockRestore();
        }
        expect(seen).not.toHaveProperty("self");
        expect(seen).toEqual({ job_id: jobId });
      }),
      runs,
    );
  });
});

describe("TestTruncateDataReturnsWhatItMeasured", () => {
  it("test_live_object_does_not_survive", () => {
    fc.assert(
      fc.property(key, fc.string(), (k, payload) => {
        const out = truncateData({ [k]: new Live(payload) }) as Record<string, unknown>;
        expect(typeof out[k]).toBe("string");
        expect(out[k]).toContain("Live object at");
      }),
      runs,
    );
  });

  it("test_return_value_is_json_serializable_without_a_default", () => {
    fc.assert(
      fc.property(key, small, (k, extra) => {
        inert(truncateData({ executor: new Live(), [k]: extra }));
      }),
      runs,
    );
  });

  it("test_small_plain_data_is_returned_faithfully", () => {
    fc.assert(
      fc.property(small, (data) => {
        fc.pre(pyJsonDumps(data).length <= MAX_TRACE_DATA_SIZE);
        // Python compares with ==, so -0.0 == 0.0 (toEqual would tell them apart).
        expect(pyDeepEqual(truncateData(data), data)).toBe(true);
      }),
      runs,
    );
  });

  it("test_oversized_data_still_truncates", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 64, max: 512 }), (k, max) => {
        const data = { blob: "x".repeat(max * k + 1) };
        const out = truncateData(data, max) as Record<string, unknown>;
        const measured = pyJsonDumps(data);
        expect(out._truncated).toBe(true);
        expect(out._original_size).toBe(measured.length);
        expect(out._original_size).toBeGreaterThan(max);
        expect(out.preview).toBe(`${measured.slice(0, max - 50)}...[TRUNCATED]`);
      }),
      runs,
    );
  });

  it("test_unencodable_data_still_falls_back_to_a_string", () => {
    fc.assert(
      fc.property(key, small, (k, v) => {
        const data: Record<string, unknown> = { [k]: v, live: new Live() };
        data.self = data;
        expect(typeof truncateData(data)).toBe("string");
      }),
      runs,
    );
  });

  it("test_nested_live_object_does_not_survive", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), (depth) => {
        let data: unknown = [new Live()];
        for (let i = 0; i < depth; i++) data = { deep: data };
        inert(truncateData({ ctx: data }));
      }),
      runs,
    );
  });

  it("test_none_is_preserved", () => {
    expect(truncateData(null)).toBeNull();
    expect(truncateData(undefined)).toBeUndefined();
  });
});
