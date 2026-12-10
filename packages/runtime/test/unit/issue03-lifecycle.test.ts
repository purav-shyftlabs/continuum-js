// Ported from tests/unit/test_issue03_tools_infra.py @ continuum 2.1.0 (fa2f7de)
//
// TestLifecycleExceptionHandling. Python checks inspect.getsource(OrchestratorLifecycle.initialize)
// for the `except (KeyboardInterrupt, SystemExit): raise` clause. JS has neither exception, so the
// port checks that initialize() keeps the comment recording that decision (spec 06 §1, §4).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("TestLifecycleExceptionHandling", () => {
  it("test_keyboard_interrupt_not_swallowed", () => {
    const source = readFileSync(new URL("../../src/lifecycle.ts", import.meta.url), "utf8");
    const initialize = source.slice(
      source.indexOf("async initialize()"),
      source.indexOf("async _initializeClients()"),
    );
    expect(initialize).toContain("KeyboardInterrupt");
    expect(initialize).toContain("SystemExit");
  });
});
