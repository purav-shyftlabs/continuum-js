// Ported from tests/unit/test_issue04_temporal_eval.py @ continuum 2.1.0 (fa2f7de)
// The temporal.types classes only (07-WP4). TestRetryPolicyExplicit is 07-WP5 (workflow source),
// TestRegistryThreadSafety is in registry-concurrency.test.ts, the evaluation and redaction classes
// belong to 07-WP7/WP8 and 03-WP1.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentActivityResult,
  type AgentStep,
  ConditionalStep,
  parseStep,
  WaitStep,
  WorkflowInput,
} from "../../src/types/index.js";

const STEP_TYPES = ["agent", "approval", "parallel", "conditional", "wait"];
const MAX_WAIT = 86400 * 7;
// zod records rebuild the object, so an own "__proto__" key is dropped; JSON payloads never need it.
const key = fc.string().filter((k) => k !== "__proto__");
const metadata = fc.dictionary(key, fc.jsonValue());

describe("test_issue04_temporal_eval", () => {
  describe("TestStepValidation", () => {
    it("test_parse_step_valid_agent", () => {
      fc.assert(
        fc.property(fc.string(), (name) => {
          const step = parseStep({ type: "agent", agent_name: name });
          expect(step.type).toBe("agent");
          expect((step as AgentStep).agent_name).toBe(name);
        }),
      );
    });

    it("test_parse_step_unknown_type_raises", () => {
      const unknown = fc.oneof(
        fc.string().filter((s) => !STEP_TYPES.includes(s)),
        fc.integer(),
        fc.boolean(),
      );
      fc.assert(
        fc.property(unknown, (type) => {
          expect(() => parseStep({ type })).toThrow(/^Unknown step type/);
        }),
      );
    });

    it("test_parse_step_missing_type_raises", () => {
      const noType = fc.dictionary(
        fc.string().filter((k) => k !== "type"),
        fc.jsonValue(),
      );
      fc.assert(
        fc.property(noType, (data) => {
          expect(() => parseStep(data)).toThrow(/^Unknown step type: None$/);
        }),
      );
    });
  });

  describe("TestConditionalStepConfigurable", () => {
    it("test_default_values", () => {
      fc.assert(
        fc.property(fc.string(), (agent) => {
          const step = ConditionalStep.parse({ condition_agent: agent });
          expect(step.timeout).toBe(300);
          expect(step.retries).toBe(3);
        }),
      );
    });

    it("test_custom_values", () => {
      fc.assert(
        fc.property(fc.string(), fc.nat(), fc.nat(), metadata, (agent, timeout, retries, meta) => {
          const step = ConditionalStep.parse({
            condition_agent: agent,
            timeout,
            retries,
            metadata: meta,
          });
          expect(step.timeout).toBe(timeout);
          expect(step.retries).toBe(retries);
          expect(step.metadata).toEqual(meta);
        }),
      );
    });
  });

  describe("TestAgentActivityResultNullSafety", () => {
    it("test_from_response_with_none_usage", () => {
      fc.assert(
        fc.property(fc.string(), (content) => {
          const result = AgentActivityResult.fromAgentResponse({
            content,
            status: "success",
            structured_output: null,
            usage: null,
            agents_used: [],
            error: null,
          });
          expect(result.usage).toEqual({});
          expect(result.content).toBe(content);
        }),
      );
    });

    it("test_from_response_with_partial_usage", () => {
      fc.assert(
        fc.property(fc.nat(), fc.string(), (prompt, content) => {
          const result = AgentActivityResult.fromAgentResponse({
            content,
            status: "success",
            structured_output: null,
            usage: { prompt_tokens: prompt, completion_tokens: null, total_tokens: null },
            agents_used: ["agent-1"],
            error: null,
          });
          expect(result.usage.prompt_tokens).toBe(prompt);
          expect(result.usage.completion_tokens).toBe(0);
          expect(result.usage.total_tokens).toBe(0);
        }),
      );
    });
  });

  describe("TestWaitStepValidation", () => {
    it("test_valid_duration", () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: MAX_WAIT }), (d) => {
          expect(WaitStep.parse({ duration_seconds: d }).duration_seconds).toBe(d);
        }),
      );
    });

    it("test_zero_duration_rejected", () => {
      expect(WaitStep.safeParse({ duration_seconds: 0 }).success).toBe(false);
    });

    it("test_negative_duration_rejected", () => {
      fc.assert(
        fc.property(fc.integer({ max: -1 }), (d) => {
          expect(WaitStep.safeParse({ duration_seconds: d }).success).toBe(false);
        }),
      );
    });

    it("test_max_duration_accepted", () => {
      expect(WaitStep.parse({ duration_seconds: MAX_WAIT }).duration_seconds).toBe(MAX_WAIT);
    });

    it("test_over_max_duration_rejected", () => {
      fc.assert(
        fc.property(fc.integer({ min: MAX_WAIT + 1 }), (d) => {
          expect(WaitStep.safeParse({ duration_seconds: d }).success).toBe(false);
        }),
      );
    });
  });

  describe("TestWorkflowInputPayloadSize", () => {
    it("test_normal_input_accepted", () => {
      fc.assert(
        fc.property(fc.string({ unit: "grapheme" }), (text) => {
          expect(WorkflowInput.parse({ steps: [], initial_input: text }).initial_input).toBe(text);
        }),
      );
    });

    it("test_oversized_input_rejected", () => {
      // The limit counts code points: 2,000,000 astral characters (4M UTF-16 units) still fit.
      const astral = "\u{1F600}".repeat(2_000_000);
      expect(WorkflowInput.safeParse({ steps: [], initial_input: astral }).success).toBe(true);
      fc.assert(
        fc.property(fc.constantFrom("x", "é", "\u{1F600}"), fc.nat(5), (ch, extra) => {
          const huge = ch.repeat(2_000_001 + extra);
          expect(WorkflowInput.safeParse({ steps: [], initial_input: huge }).success).toBe(false);
        }),
        { numRuns: 10 },
      );
    });
  });
});
