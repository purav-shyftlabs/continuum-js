// TS-only: tool-call arguments keep integers beyond 2**53 exactly on their way to the MCP server
// (Python's json.loads keeps them; a plain JSON.parse would round them to another number).
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ToolExecutor, ToolExecutorConfig } from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";

const big = fc.oneof(
  fc.bigInt({ min: 2n ** 53n, max: 10n ** 40n }),
  fc.bigInt({ min: -(10n ** 40n), max: -(2n ** 53n) }),
);

describe("ToolExecutor big-int arguments", () => {
  it("sends the model's exact integer to the server", async () => {
    await fc.assert(
      fc.asyncProperty(big, async (n) => {
        const callTool = vi.fn(async () => ({ content: [] }));
        const server = fakeServer("srv", [], { callTool });
        const ex = new ToolExecutor({ config: new ToolExecutorConfig({ rateLimitPerSecond: 0 }) });
        const tool = { name: "refund", inputSchema: { type: "object", properties: {} } };
        ex.toolRegistry = new Map([["refund", [server, tool]]]) as typeof ex.toolRegistry;
        await ex.executeToolCall({
          id: "c1",
          type: "function",
          function: { name: "refund", arguments: `{"order_id": ${n}}` },
        });
        const args = (callTool.mock.calls[0] as unknown[])[1];
        expect(JSON.stringify(args)).toBe(`{"order_id":${n}}`);
        expect(pyJsonDumps(args)).toBe(`{"order_id": ${n}}`);
      }),
      { numRuns: 25 },
    );
  });
});
