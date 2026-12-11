// TS-only: the spec 03 section 3.3 defaults table for the LLM errors and their context folding
// (no Python test covers llm/exceptions.py directly).
import { ErrorCategory, type ErrorSeverity, OrchestratorError } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  LLMAuthenticationError,
  LLMContentFilterError,
  LLMContextLengthError,
  LLMError,
  LLMFallbackExhaustedError,
  LLMInvalidRequestError,
  LLMRateLimitError,
  LLMServiceUnavailableError,
  LLMStreamingError,
  LLMTimeoutError,
  LLMToolCallError,
} from "../../src/index.js";

const TABLE: [typeof LLMError, string, string, ErrorCategory, ErrorSeverity][] = [
  [LLMError, "An LLM error occurred", "LLM_ERROR", "provider", "high"],
  [LLMAuthenticationError, "LLM authentication failed", "LLM_AUTH_ERROR", "authentication", "high"],
  [LLMRateLimitError, "LLM rate limit exceeded", "LLM_RATE_LIMIT", "rate_limit", "medium"],
  [LLMTimeoutError, "LLM request timed out", "LLM_TIMEOUT", "timeout", "medium"],
  [
    LLMContextLengthError,
    "LLM context length exceeded",
    "LLM_CONTEXT_LENGTH",
    "validation",
    "high",
  ],
  [LLMInvalidRequestError, "Invalid LLM request", "LLM_INVALID_REQUEST", "validation", "high"],
  [
    LLMServiceUnavailableError,
    "LLM service unavailable",
    "LLM_SERVICE_UNAVAILABLE",
    "network",
    "high",
  ],
  [
    LLMFallbackExhaustedError,
    "All LLM fallback models exhausted",
    "LLM_FALLBACK_EXHAUSTED",
    "provider",
    "critical",
  ],
  [LLMToolCallError, "LLM tool call failed", "LLM_TOOL_CALL_ERROR", "internal", "high"],
  [LLMStreamingError, "LLM streaming failed", "LLM_STREAMING_ERROR", "provider", "medium"],
  [
    LLMContentFilterError,
    "Content filtered by LLM provider",
    "LLM_CONTENT_FILTER",
    "validation",
    "medium",
  ],
];

describe("LLM errors", () => {
  it.each(TABLE)("%o defaults", (Cls, message, code, category, severity) => {
    for (const m of [undefined, null, ""]) {
      const e = new Cls(m);
      expect(e).toBeInstanceOf(OrchestratorError);
      expect(e.name).toBe(Cls.prototype.name);
      expect([e.message, e.errorCode, e.category, e.severity]).toEqual([
        message,
        code,
        category,
        severity,
      ]);
      expect(e.toDict().error_type).toBe(Cls.prototype.name);
    }
    expect(Object.values(ErrorCategory)).toContain(category);
  });

  it("folds model/provider (truthy only) after the subclass keys", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.option(fc.double({ noNaN: true })),
        (model, provider, retry) => {
          const e = new LLMRateLimitError("x", { model, provider, retryAfter: retry });
          const expected: Record<string, unknown> = {};
          if (retry !== null) expected.retry_after_seconds = retry;
          if (model) expected.model = model;
          if (provider) expected.provider = provider;
          expect(Object.keys(e.context)).toEqual(Object.keys(expected));
          expect(e.context).toEqual(expected);
          expect([e.model, e.provider, e.retryAfter]).toEqual([model, provider, retry]);
        },
      ),
    );
  });

  it("keeps 0 for the `is not None` fields and drops empty lists and dicts", () => {
    expect(new LLMTimeoutError(null, { timeout: 0 }).context).toEqual({ timeout_seconds: 0 });
    expect(new LLMContextLengthError(null, { maxTokens: 0, requestedTokens: 5 }).context).toEqual({
      max_tokens: 0,
      requested_tokens: 5,
    });
    expect(
      new LLMFallbackExhaustedError(null, { attemptedModels: [], errors: [] }).context,
    ).toEqual({});
    expect(new LLMToolCallError(null, { toolName: "", toolArguments: {} }).context).toEqual({});
    expect(new LLMContentFilterError(null, { filterReason: "" }).context).toEqual({});
  });

  it("fallback-exhausted records the error count and Python type names", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { minLength: 1 }),
        fc.array(fc.constantFrom(TypeError, RangeError, LLMTimeoutError), {
          minLength: 1,
          maxLength: 4,
        }),
        (models, kinds) => {
          const errors = kinds.map((K) => new K());
          const e = new LLMFallbackExhaustedError(null, {
            attemptedModels: models,
            errors,
            model: "m",
          });
          expect(e.context).toEqual({
            attempted_models: models,
            error_count: errors.length,
            error_types: errors.map((x) => x.name),
            model: "m",
          });
        },
      ),
    );
  });

  it("tool-call and content-filter context", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.dictionary(fc.string(), fc.string(), { minKeys: 1 }),
        fc.string({ minLength: 1 }),
        (tool, args, reason) => {
          expect(
            new LLMToolCallError(null, { toolName: tool, toolArguments: args }).context,
          ).toEqual({
            tool_name: tool,
            tool_arguments: args,
          });
          expect(new LLMContentFilterError(null, { filterReason: reason }).context).toEqual({
            filter_reason: reason,
          });
        },
      ),
    );
  });
});
