// Ported from tests/unit/temporal/test_approval_exports.py @ continuum 2.1.0 (fa2f7de)
// temporalToolApproval is reachable from the runtime entry, and only there. Python hides temporalio
// in a subprocess; here every @temporalio module is mocked to fail to load, for a fresh module graph.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Python `continuum.temporal.__all__`, by TS name (WorkflowStep is a type only).
const ALL = [
  "TemporalClient",
  "getTemporalClient",
  "resetTemporalClient",
  "TemporalConfig",
  "AgentRegistry",
  "getAgentRegistry",
  "resetAgentRegistry",
  "WorkerManager",
  "getWorkerManager",
  "resetWorkerManager",
  "HumanInLoopManager",
  "ApprovalNotificationConfig",
  "temporalToolApproval",
  "temporalApprovalHandler",
  "StepType",
  "AgentStep",
  "ApprovalStep",
  "ParallelStep",
  "ConditionalStep",
  "WaitStep",
  "parseStep",
  "AgentActivityParams",
  "AgentActivityResult",
  "NotificationParams",
  "ApprovalRequest",
  "ApprovalDecision",
  "WorkflowInput",
  "WorkflowResult",
  "run_agent_activity",
  "send_notification_activity",
  "AgentWorkflow",
  "SequentialAgentWorkflow",
  "ParallelAgentWorkflow",
  "LoopAgentWorkflow",
  "TemporalError",
  "TemporalConnectionError",
  "TemporalWorkflowError",
  "TemporalActivityError",
  "AgentNotRegisteredError",
  "ApprovalTimeoutError",
  "WorkflowCancelledError",
];

const TEMPORALIO = ["activity", "client", "common", "worker", "workflow"].map(
  (m) => `@temporalio/${m}`,
);

/** Import `path` in a fresh module graph where every @temporalio package fails to load. */
async function importWithoutTemporalio(path: string): Promise<Record<string, unknown>> {
  vi.resetModules();
  for (const m of TEMPORALIO) {
    vi.doMock(m, () => {
      throw new Error(`Cannot find package '${m}'`);
    });
  }
  return import(path);
}

afterEach(() => {
  for (const m of TEMPORALIO) vi.doUnmock(m);
  vi.resetModules();
});

describe("TestTheNameIsPartOfThePublicApi", () => {
  let mod: Record<string, unknown>;
  // The first import transforms the whole runtime graph; slow on a cold, loaded host.
  beforeAll(async () => {
    mod = await import("../../src/index.js");
  }, 120_000);

  it("test_it_is_importable_from_the_package", () => {
    expect(typeof mod.temporalToolApproval).toBe("function");
  });

  it("test_it_is_in_dunder_all", () => {
    expect(Object.keys(mod)).toContain("temporalToolApproval");
    expect(Object.keys(mod)).toContain("temporalApprovalHandler");
  });

  it("test_every_exported_name_actually_resolves", () => {
    const missing = ALL.filter((n) => mod[n] === undefined);
    expect(missing, "names the package does not export").toEqual([]);
  });
});

describe("TestWithoutTheTemporalExtra", () => {
  it("test_the_package_still_imports", async () => {
    const mod = await importWithoutTemporalio("../../src/types/index.js");
    expect(mod.ApprovalDecision, "types went missing").toBeDefined();
    expect(mod.TemporalConfig, "config went missing").toBeDefined();
  });

  it("test_the_approval_handler_is_absent_rather_than_inert", async () => {
    const types = await importWithoutTemporalio("../../src/types/index.js");
    expect(types.temporalToolApproval).toBeUndefined();
    expect(types.temporalApprovalHandler).toBeUndefined();
    // The runtime entry fails loudly instead of building a handler that defers forever.
    const err = await importWithoutTemporalio("../../src/index.js").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).cause ?? err)).toMatch(/@temporalio/);
  });
});
