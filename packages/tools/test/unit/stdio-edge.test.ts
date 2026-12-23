// TS-only: on Next.js's edge runtime (NEXT_RUNTIME=edge) an MCP stdio server never imports the
// stdio transport (child_process): building it fails with a clear message instead.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCPServerStdio } from "../../src/index.js";

describe("MCPServerStdio on the edge runtime (TS-only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses to build a stdio transport", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const server = new MCPServerStdio({ command: "node", args: [] }, { name: "fs" });
    const create = (server as unknown as { createTransport(): Promise<unknown> }).createTransport;
    await expect(create.call(server)).rejects.toThrow(/cannot run on the edge runtime/);
  });
});
