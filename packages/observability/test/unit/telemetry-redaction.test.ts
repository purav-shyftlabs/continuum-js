// Ported from tests/unit/observability/test_telemetry_redaction.py @ continuum 2.1.0 (fa2f7de)
// TestRedactForTelemetry only. TestStartTraceRedaction moves to the agent group (01-WP4); TestSpanScopeRedaction lands with
// SpanScope (06-WP4). Each Python example becomes a property over generated payloads and policies.
import {
  compareCodePoints,
  PolicyDecision,
  type PolicyStore,
  useActivePolicy,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { redactForTelemetry } from "../../src/data-redaction.js";

const word = fc.stringMatching(/^[a-z ]{0,20}$/);
const secret = fc.stringMatching(/^[a-zA-Z0-9]{20,40}$/).map((s) => `sk-${s}`);
const label = fc.string({ minLength: 1, maxLength: 6, unit: "grapheme" });
const labels = fc.uniqueArray(label, { minLength: 1, maxLength: 5 });
const subject = fc.string({ minLength: 0, maxLength: 8 });
const policyName = fc.option(fc.string({ maxLength: 10 }), { nil: null });

function store(allowed: boolean, name: string | null = null) {
  const check = vi.fn(() => new PolicyDecision({ allowed, policyName: name, reason: "r" }));
  return { store: { check } as unknown as PolicyStore, check };
}

function placeholder(name: string | null) {
  return { _redacted: `restricted by data-label policy${name ? ` '${name}'` : ""}` };
}

describe("TestRedactForTelemetry", () => {
  it("test_no_policy_still_masks_secrets", () => {
    fc.assert(
      fc.property(word, secret, (query, key) => {
        const out = redactForTelemetry({ query, api_key: key }) as Record<string, unknown>;
        expect(JSON.stringify(out)).not.toContain(key);
        expect(out.query).toBe(query);
      }),
    );
  });

  it("test_denied_label_returns_placeholder", () => {
    fc.assert(
      fc.property(subject, labels, policyName, word, (s, ls, name, text) => {
        const { store: ps, check } = store(false, name);
        const out = redactForTelemetry(
          { query: `my SSN is ${text}` },
          { policyStore: ps, subject: s, labels: new Set(ls) },
        );
        expect(out).toEqual(placeholder(name));
        expect(check).toHaveBeenCalledExactlyOnceWith(
          [s, ...[...ls].sort(compareCodePoints)],
          "telemetry",
        );
      }),
    );
  });

  it("test_allowed_label_passes_through_but_masks_secrets", () => {
    fc.assert(
      fc.property(subject, labels, word, secret, (s, ls, query, tok) => {
        const { store: ps } = store(true);
        const out = redactForTelemetry(
          { query, token: tok },
          { policyStore: ps, subject: s, labels: new Set(ls) },
        ) as Record<string, unknown>;
        expect(out.query).toBe(query);
        expect(JSON.stringify(out)).not.toContain(tok);
      }),
    );
  });

  it("test_uses_ambient_policy_when_not_passed", () => {
    fc.assert(
      fc.property(subject, labels, policyName, (s, ls, name) => {
        const { store: ps, check } = store(false, name);
        const out = useActivePolicy(ps, s, { data_labels: new Set(ls) }, () =>
          redactForTelemetry({ query: "secret stuff" }),
        );
        expect(out).toEqual(placeholder(name));
        expect(check).toHaveBeenCalledExactlyOnceWith(
          [s, ...[...ls].sort(compareCodePoints)],
          "telemetry",
        );
      }),
    );
    // Outside the block there is no policy again.
    expect(redactForTelemetry({ query: "x" })).toEqual({ query: "x" });
  });

  it("test_subject_only_when_no_labels", () => {
    fc.assert(
      fc.property(subject, fc.constantFrom(null, undefined, new Set<string>()), (s, ls) => {
        const { store: ps, check } = store(true);
        redactForTelemetry({ q: "x" }, { policyStore: ps, subject: s, labels: ls });
        expect(check).toHaveBeenCalledExactlyOnceWith(s, "telemetry");
      }),
    );
  });

  it("test_mask_secrets_false_passes_structured_data_through", () => {
    fc.assert(
      fc.property(fc.nat(), fc.nat(), word, (p, c, method) => {
        const data = { usage: { prompt_tokens: p, completion_tokens: c }, auth_method: method };
        const out = redactForTelemetry(data, { maskSecrets: false });
        expect(out).toBe(data);
        // The default (mask) would have hidden both: the gate is the only thing spans get.
        expect(redactForTelemetry(data)).not.toEqual(data);
      }),
    );
  });

  it("test_mask_secrets_false_still_redacts_on_deny", () => {
    fc.assert(
      fc.property(subject, labels, policyName, fc.nat(), (s, ls, name, p) => {
        const { store: ps } = store(false, name);
        const out = redactForTelemetry(
          { usage: { prompt_tokens: p } },
          { policyStore: ps, subject: s, labels: new Set(ls), maskSecrets: false },
        );
        expect(out).toEqual(placeholder(name));
      }),
    );
  });
});
