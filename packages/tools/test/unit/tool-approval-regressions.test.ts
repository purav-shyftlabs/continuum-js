// TS-only regressions for the approval gate: a non-string pattern must fail closed (Python's
// fnmatch raises TypeError before the tool runs), and a timeout past setTimeout's 2^31-1 ms limit
// must wait the full time, as asyncio.wait_for does.
import type { ToolCall } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCPUtil,
  needsApproval,
  requestApproval,
  ToolApprovalDecision,
  type ToolApprovalHandler,
  ToolApprovalRequest,
  ToolApprovalSettings,
  ToolExecutor,
  ToolExecutorConfig,
} from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ident = fc.stringMatching(/^[a-z][a-z0-9_]{0,12}$/);
const nonStringPattern = fc.oneof(
  ident.map((s) => new RegExp(`${s}.*`)),
  fc.integer(),
  fc.object(),
  fc.constant(null),
);
const req = (toolName = "transfer_funds") =>
  new ToolApprovalRequest({ toolName, arguments: {}, agentName: "a" });

describe("non-string approval patterns", () => {
  it("needsApproval and covers raise TypeError instead of skipping the gate", () => {
    fc.assert(
      fc.property(ident, nonStringPattern, (tool, pattern) => {
        const tools = [pattern] as unknown as string[];
        expect(() => needsApproval(tool, tools)).toThrow(TypeError);
        expect(() => new ToolApprovalSettings({ tools }).covers(tool)).toThrow(TypeError);
      }),
    );
  });

  it("the executor never runs the tool", async () => {
    await fc.assert(
      fc.asyncProperty(ident, nonStringPattern, async (tool, pattern) => {
        const ex = new ToolExecutor({ config: new ToolExecutorConfig({ timeoutSeconds: 30 }) });
        ex.toolRegistry = new Map([[tool, [fakeServer("srv"), { name: tool, inputSchema: {} }]]]);
        const invoked = vi.spyOn(MCPUtil, "invokeMcpToolWithArtifact");
        const handler = vi.fn<ToolApprovalHandler>();
        const call: ToolCall = {
          id: "c",
          type: "function",
          function: { name: tool, arguments: "{}" },
        };
        const approval = new ToolApprovalSettings({
          tools: [pattern] as unknown as string[],
          handler,
        });
        await expect(ex.executeToolCall(call, { approval })).rejects.toBeInstanceOf(TypeError);
        expect(invoked).not.toHaveBeenCalled();
        invoked.mockRestore();
      }),
      { numRuns: 20 },
    );
  });
});

describe("approval timeouts past the setTimeout limit", () => {
  const longTimeout = fc.oneof(
    fc.double({ min: 2147483.648, max: 1e12, noNaN: true }),
    fc.constant(Number.POSITIVE_INFINITY),
  );

  it("a reviewer answering later than 2^31-1 ms would allow is still heard", async () => {
    await fc.assert(
      fc.asyncProperty(longTimeout, async (timeout) => {
        const late: ToolApprovalHandler = () =>
          new Promise((r) => setTimeout(() => r(new ToolApprovalDecision({ approved: true })), 20));
        const decision = await requestApproval(req(), late, timeout);
        expect(decision.approved).toBe(true);
      }),
      { numRuns: 5 },
    );
  });

  it("the full timeout still elapses and denies", async () => {
    vi.useFakeTimers();
    const timeout = 30 * 24 * 3600;
    const never: ToolApprovalHandler = () => new Promise(() => {});
    let decision: ToolApprovalDecision | undefined;
    void requestApproval(req(), never, timeout).then((d) => {
      decision = d;
    });
    await vi.advanceTimersByTimeAsync(timeout * 1000 - 1000);
    expect(decision).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(decision?.approved).toBe(false);
    expect(decision?.reason).toBe("No reviewer responded within 2592000.0s (timed out).");
  });
});
