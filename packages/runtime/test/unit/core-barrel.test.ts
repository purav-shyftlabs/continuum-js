// TS-only: the `@shyftlabs/continuum-runtime/core` barrel exports exactly continuum.core.__all__ (15 names)
// plus the ConfigValidationIssue alias, and `./compat` the snake_case aliases (spec 06 §1.2).
import { describe, expect, it } from "vitest";
import * as compat from "../../src/compat.js";
import * as core from "../../src/core/index.js";
import * as root from "../../src/index.js";

describe("core barrel", () => {
  it("exports exactly the __all__ names plus ConfigValidationIssue", () => {
    expect(Object.keys(core).sort()).toEqual(
      [
        "HealthCheck",
        "HealthCheckResult",
        "HealthStatus",
        "getHealthChecker",
        "checkAllHealth",
        "ConfigurationError",
        "ConfigValidationIssue",
        "OrchestratorLifecycle",
        "getLifecycleManager",
        "initializeOrchestrator",
        "shutdownOrchestrator",
        "validateConfiguration",
        "Container",
        "ContainerConfig",
        "getContainer",
        "resetContainer",
      ].sort(),
    );
    expect(core.ConfigValidationIssue).toBe(core.ConfigurationError);
    expect(root.ConfigValidationIssue).toBe(core.ConfigurationError);
    expect("ConfigurationError" in root).toBe(false);
  });

  it("compat maps each snake_case name to its camelCase function", () => {
    const camel = (s: string) => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
    expect(Object.keys(compat).sort()).toEqual([
      "check_all_health",
      "get_container",
      "get_health_checker",
      "get_lifecycle_manager",
      "initialize_orchestrator",
      "reset_container",
      "shutdown_orchestrator",
      "validate_configuration",
    ]);
    for (const [name, fn] of Object.entries(compat)) {
      expect(fn).toBe((core as Record<string, unknown>)[camel(name)]);
    }
  });
});
