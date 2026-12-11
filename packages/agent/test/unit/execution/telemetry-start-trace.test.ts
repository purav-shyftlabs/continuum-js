// Ported from tests/unit/observability/test_telemetry_redaction.py @ continuum 2.1.0 (fa2f7de)
// TestStartTraceRedaction: RunLifecycle.startTrace redacts the trace input before it reaches
// Langfuse when the agent's policy denies `telemetry` for the run's labels. The tainted input is
// generated. TestRedactForTelemetry and the SpanScope classes are ported in @shyftlabs/continuum-observability.
import { AccessPolicy, PolicyStore } from "@shyftlabs/continuum-core";
import { forkTraceContext, TracingManager } from "@shyftlabs/continuum-observability";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RunLifecycle } from "../../../src/execution/run-lifecycle.js";
import { AgentConfig, BaseAgent } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { runs } from "./fakes.js";

const ssn = fc
  .tuple(
    fc.integer({ min: 100, max: 999 }),
    fc.integer({ min: 10, max: 99 }),
    fc.integer({ min: 1000, max: 9999 }),
  )
  .map(([a, b, c]) => `${a}-${b}-${c}`);

describe("TestStartTraceRedaction", () => {
  it("test_start_trace_redacts_input_when_denied", async () => {
    await fc.assert(
      // Each run in its own trace scope: startTrace sets the context, as in Python.
      fc.asyncProperty(ssn, (secret) =>
        forkTraceContext(async () => {
          const captured: Record<string, unknown> = {};
          const spy = vi
            .spyOn(TracingManager.prototype, "createTrace")
            .mockImplementation((_name, options = {}) => {
              captured.input = options.input;
              return { id: "t1", langfuseTrace: null } as never;
            });
          const agent = new BaseAgent({ name: "a", instructions: "t", config: new AgentConfig() });
          const store = new PolicyStore();
          store.addPolicy(
            new AccessPolicy({
              name: "no_pii_telemetry",
              subjects: ["pii"],
              resources: ["telemetry"],
              effect: "deny",
            }),
          );
          agent.policyStore = store;
          const ctx = createRunContext({ dataLabels: ["pii"] });
          await new RunLifecycle().startTrace(agent, ctx, null, `my SSN ${secret}`);
          spy.mockRestore();
          expect(captured.input).not.toBeUndefined();
          expect(JSON.stringify(captured.input)).not.toContain(secret);
          expect(JSON.stringify(captured.input)).toContain("_redacted");
        }),
      ),
      runs,
    );
  });
});
