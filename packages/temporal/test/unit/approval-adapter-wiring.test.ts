// Ported from tests/unit/agent/test_tool_approval_wiring.py @ continuum 2.1.0 (fa2f7de)
// The adapter case of TestTheTemporalRouteIsNowAvailable (07-WP6); the AgentWorkflow cases are in
// workflows/tool-approval-wiring.test.ts and the rest of the file is the agent group's.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = readFileSync(new URL("../../src/approval-adapter.ts", import.meta.url), "utf8");

describe("TestTheTemporalRouteIsNowAvailable", () => {
  it("test_an_unreachable_workflow_defers_rather_than_denying", () => {
    expect(src).toContain("deferred: true");
    // Python splits at the first `def handler`; the TS handlers are the returned arrow functions.
    const beforeHandlers = src.split("return async")[0] ?? "";
    expect(beforeHandlers, "a failure path returns approval").not.toContain("approved: true");
    // Every decision that is not the "approved" status path refuses.
    expect(src.match(/approved: true/g) ?? []).toHaveLength(1);
  });
});
