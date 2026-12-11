// Ported from tests/unit/test_persist_state_default.py @ continuum 2.1.0 (fa2f7de)
// RunnerConfig.persistState defaults from settings (PERSIST_RUN_STATE, off by default) and an
// explicit value wins; ContextService writes run state only when it is on, and with the default
// config never builds the global state manager (no Redis connection, no warning). The Settings
// cases are in packages/core. Run ids, user ids and turn limits are generated.
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ContextService, RunContext, RunnerConfig } from "../../src/index.js";
import type { RunStateManager } from "../../src/persistence/index.js";
import * as state from "../../src/persistence/state.js";
import { agentWith, ident, runs } from "./services-fakes.js";

vi.mock("../../src/persistence/state.js", async (importOriginal) => {
  const mod = await importOriginal<typeof state>();
  return { ...mod, getGlobalStateManager: vi.fn(mod.getGlobalStateManager) };
});

const ctxArb = fc.record({
  runId: fc.stringMatching(/^run-[0-9a-f]{3,8}$/),
  sessionId: fc.option(fc.stringMatching(/^sess-[a-z0-9]{1,6}$/), { nil: null }),
  userId: fc.option(fc.stringMatching(/^user-[0-9]{1,4}$/), { nil: null }),
  maxTurns: fc.integer({ min: 1, max: 50 }),
  traceId: fc.option(fc.stringMatching(/^trace-[a-z]{1,6}$/), { nil: null }),
});

function serviceWithMockManager(persistState: boolean) {
  const manager = { save: vi.fn(async () => undefined), load: vi.fn(async () => null) };
  const svc = new ContextService({
    stateManager: manager as unknown as RunStateManager,
    config: new RunnerConfig({ persistState }),
  });
  return { svc, manager };
}

describe("TestPersistStateConfig", () => {
  /** Env-independent: the field defaults from global settings, not a hard-coded literal. */
  it("test_runnerconfig_default_tracks_settings", () => {
    fc.assert(
      fc.property(fc.boolean(), (flag) => {
        overrideSettings({ persistRunState: flag });
        expect(new RunnerConfig().persistState).toBe(flag);
      }),
      runs,
    );
  });

  it("test_explicit_override_wins", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (setting, explicit) => {
        overrideSettings({ persistRunState: setting });
        expect(new RunnerConfig({ persistState: explicit }).persistState).toBe(explicit);
      }),
      runs,
    );
  });
});

describe("TestPersistStateRuntime", () => {
  it("test_off_does_not_write", async () => {
    await fc.assert(
      fc.asyncProperty(ident, ctxArb, async (name, init) => {
        const { svc, manager } = serviceWithMockManager(false);
        await svc.createRunState(agentWith({}, null, {}, name), new RunContext(init));
        expect(manager.save).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_on_writes", async () => {
    await fc.assert(
      fc.asyncProperty(ident, ctxArb, async (name, init) => {
        const { svc, manager } = serviceWithMockManager(true);
        const created = await svc.createRunState(
          agentWith({}, null, {}, name),
          new RunContext(init),
        );
        expect(manager.save).toHaveBeenCalledExactlyOnceWith(created);
        expect(created.toDict()).toMatchObject({
          run_id: init.runId,
          session_id: init.sessionId,
          user_id: init.userId,
          current_agent: name,
          entry_agent: name,
          agent_stack: [name],
          max_turns: init.maxTurns,
          trace_id: init.traceId,
          status: "running",
        });
      }),
      runs,
    );
  });
});

describe("TestTicketRegression", () => {
  /** With the default (disabled) config the global state manager is never constructed. */
  it("test_default_never_builds_state_manager", async () => {
    await fc.assert(
      fc.asyncProperty(ident, ctxArb, async (name, init) => {
        overrideSettings({ persistRunState: false });
        vi.mocked(state.getGlobalStateManager).mockClear();
        const svc = new ContextService({ config: new RunnerConfig() });
        const created = await svc.createRunState(
          agentWith({}, null, {}, name),
          new RunContext(init),
        );
        await svc.saveRunState(created);
        expect(state.getGlobalStateManager).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  /** The ticket's symptom: no "state persistence" warning per run with the default config. */
  it("test_default_emits_no_redis_warning", async () => {
    overrideSettings({ persistRunState: false });
    const logs = captureLogs({ logger: "continuum" });
    const svc = new ContextService({ config: new RunnerConfig() });
    const created = await svc.createRunState(agentWith(), new RunContext({ runId: "run-001" }));
    await svc.saveRunState(created);
    const warnings = logs.records
      .filter((r) => r.levelno >= 30)
      .map((r) => r.getMessage().toLowerCase());
    expect(warnings.some((m) => m.includes("state persistence"))).toBe(false);
  });
});
