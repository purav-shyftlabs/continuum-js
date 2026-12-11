// Ported from tests/unit/observability/test_telemetry_redaction.py @ continuum 2.1.0 (fa2f7de)
// TestSpanScopeRedaction (06-WP4): SpanScope is the single chokepoint every span passes through, so
// a tool-call span (no @observe) is redacted too. Payloads, subjects and labels are generated.
import { PolicyDecision, type PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import * as tc from "../../src/trace-context.js";

const ssn = fc
  .tuple(fc.integer({ min: 100, max: 999 }), fc.integer({ min: 10, max: 99 }))
  .map(([a, b]) => `${a}-${b}-6789`);
const labels = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 3 });
const subject = fc.stringMatching(/^[a-z]{1,8}$/);
const runs = { numRuns: 30 };

function denyStore(): PolicyStore {
  const decision = new PolicyDecision({ allowed: false, policyName: "p", reason: "deny" });
  return { check: vi.fn(() => decision) } as unknown as PolicyStore;
}

describe("TestSpanScopeRedaction", () => {
  it("test_span_input_redacted_when_denied", () => {
    fc.assert(
      fc.property(ssn, subject, labels, (value, s, ls) => {
        const captured: Record<string, unknown> = {};
        const parent = {
          span: (kw: Record<string, unknown>) => {
            Object.assign(captured, kw);
            return { end: vi.fn() };
          },
        };
        const spy = vi
          .spyOn(tc.internals, "getParentClient")
          .mockReturnValue(parent as unknown as tc.ObservationClient);
        useActivePolicy(denyStore(), s, { data_labels: new Set(ls) }, () =>
          new tc.SpanScope("tool.fetch_record", { input: { args: { ssn: value } } }).run(
            () => undefined,
          ),
        );
        spy.mockRestore();
        expect(JSON.stringify(captured.input)).not.toContain(value);
        expect(JSON.stringify(captured.input)).toContain("_redacted");
      }),
      runs,
    );
  });

  it("test_set_output_redacted_when_denied", () => {
    fc.assert(
      fc.property(ssn, subject, labels, (value, s, ls) => {
        const span = useActivePolicy(denyStore(), s, { data_labels: new Set(ls) }, () => {
          const scope = new tc.SpanScope("tool.x");
          scope.setOutput({ result: `patient SSN ${value}` });
          return scope;
        });
        expect(JSON.stringify(span._output)).not.toContain(value);
        expect(JSON.stringify(span._output)).toContain("_redacted");
      }),
      runs,
    );
  });

  it("test_set_output_passes_token_usage_through_when_no_policy", () => {
    fc.assert(
      fc.property(fc.nat(), fc.nat(), (prompt, completion) => {
        const span = new tc.SpanScope("llm.x");
        const usage = { prompt_tokens: prompt, completion_tokens: completion };
        span.setOutput({ usage });
        expect((span._output as { usage: unknown }).usage).toEqual(usage);
      }),
      runs,
    );
  });
});
