// Ported from tests/unit/test_persist_state_default.py @ continuum 2.1.0 (fa2f7de)
//
// Config layer only: the RunnerConfig and ContextService tests port with 01-WP3.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { Settings } from "../../../src/index.js";

const truthy = fc
  .constantFrom("1", "true", "t", "yes", "y", "on")
  .chain((w) => fc.constantFrom(w, w.toUpperCase()));

describe("TestPersistStateConfig", () => {
  it("test_settings_default_is_off", () => {
    vi.stubEnv("PERSIST_RUN_STATE", undefined);
    expect(new Settings().persistRunState).toBe(false);
  });

  it("test_env_flag_enables", () => {
    fc.assert(
      fc.property(truthy, (v) => {
        vi.stubEnv("PERSIST_RUN_STATE", v);
        expect(new Settings().persistRunState).toBe(true);
      }),
    );
  });
});
