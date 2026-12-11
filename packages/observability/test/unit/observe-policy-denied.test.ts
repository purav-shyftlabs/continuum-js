// Ported from tests/unit/observability/test_observe_policy_denied.py @ continuum 2.1.0 (fa2f7de)
//
// TestReportErrorChokepoint (06-WP3) and TestObservePolicyDeniedNotReported (06-WP5).
// MemoryAccessDeniedError and ToolAccessDeniedError come with the agent group: until then the
// denials are local stubs that carry the PolicyDenied brand, exactly as the core
// ModelAccessDeniedError does.
import { AgentError, ModelAccessDeniedError, POLICY_DENIED } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { observe } from "../../src/decorators.js";
import * as er from "../../src/error-reporter.js";

// Stub of agent MemoryAccessDeniedError (owned by 01-WP1): only the brand matters here.
class MemoryAccessDeniedStub extends AgentError {
  static {
    MemoryAccessDeniedStub.prototype.name = "MemoryAccessDeniedError";
    Object.defineProperty(MemoryAccessDeniedStub.prototype, POLICY_DENIED, { value: true });
  }
}

// Stub of agent ToolAccessDeniedError (owned by 01-WP1).
class ToolAccessDeniedStub extends AgentError {
  static {
    ToolAccessDeniedStub.prototype.name = "ToolAccessDeniedError";
    Object.defineProperty(ToolAccessDeniedStub.prototype, POLICY_DENIED, { value: true });
  }
}

const words = fc.stringMatching(/^[a-z][a-z-]{0,15}$/);
const denial = fc.oneof(
  fc
    .tuple(words, words)
    .map(([model, policyName]) => new ModelAccessDeniedError({ model, policyName })),
  words.map((op) => new MemoryAccessDeniedStub(`Access denied: memory ${op}`)),
);
const failure = fc.oneof(
  fc.string().map((m) => new Error(m)),
  fc.string().map((m) => new TypeError(m)),
  fc.string().map((m) => new RangeError(m)),
);

function fakeReporter(): { report: ReturnType<typeof vi.fn> } {
  const reporter = { report: vi.fn() };
  vi.spyOn(er.internals, "getErrorReporter").mockReturnValue(
    reporter as unknown as er.ErrorReporter,
  );
  return reporter;
}

describe("TestReportErrorChokepoint", () => {
  it("test_policy_denied_not_forwarded_to_reporter", () => {
    fc.assert(
      fc.property(denial, (error) => {
        const reporter = fakeReporter();
        er.reportError(error);
        expect(reporter.report).not.toHaveBeenCalled();
      }),
    );
  });

  it("test_normal_error_is_forwarded_to_reporter", () => {
    fc.assert(
      fc.property(failure, (error) => {
        const reporter = fakeReporter();
        er.reportError(error);
        expect(reporter.report).toHaveBeenCalledTimes(1);
        expect(reporter.report.mock.calls[0]?.[0]).toBe(error);
      }),
    );
  });
});

const modelDenial = fc
  .tuple(words, words)
  .map(([model, policyName]) => new ModelAccessDeniedError({ model, policyName }));

describe("TestObservePolicyDeniedNotReported", () => {
  it("test_async_policy_denial_is_not_reported", async () => {
    await fc.assert(
      fc.asyncProperty(words, modelDenial, async (name, error) => {
        const rep = vi.spyOn(er, "reportError").mockImplementation(() => {});
        const run = observe({ name })(async () => {
          throw error;
        });
        await expect(run()).rejects.toBe(error); // still propagates
        expect(rep).not.toHaveBeenCalled(); // expected denial: not escalated
        rep.mockRestore();
      }),
      { numRuns: 25 },
    );
  });

  it("test_async_normal_error_is_reported", async () => {
    await fc.assert(
      fc.asyncProperty(words, failure, async (name, error) => {
        const rep = vi.spyOn(er, "reportError").mockImplementation(() => {});
        const run = observe({ name })(async () => {
          throw error;
        });
        await expect(run()).rejects.toBe(error);
        expect(rep).toHaveBeenCalledTimes(1); // real failure: reported as before
        rep.mockRestore();
      }),
      { numRuns: 25 },
    );
  });

  it("test_sync_policy_denial_is_not_reported", () => {
    fc.assert(
      fc.property(words, words, (tool, policy) => {
        const error = new ToolAccessDeniedStub(`Access denied: tool ${tool} (${policy})`);
        const rep = vi.spyOn(er, "reportError").mockImplementation(() => {});
        const run = observe({ name: `tool.${tool}` })(() => {
          throw error;
        });
        expect(run).toThrow(error);
        expect(rep).not.toHaveBeenCalled();
        rep.mockRestore();
      }),
      { numRuns: 25 },
    );
  });
});
