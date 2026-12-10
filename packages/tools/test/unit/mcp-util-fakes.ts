// Shared doubles for the MCPUtil / ToolExecutor tests (04-WP4).
import { vi } from "vitest";
import { type MCPServer, type MCPTool, ToolContextConfig } from "../../src/index.js";

/** A plain stand-in for the Python MagicMock server. */
export function fakeServer(
  name: string,
  toolNames: string[] = [],
  extra: Record<string, unknown> = {},
): MCPServer {
  const tools: MCPTool[] = toolNames.map((tn) => ({
    name: tn,
    description: `Tool ${tn}`,
    inputSchema: { type: "object", properties: {} },
  }));
  return {
    name,
    nameIsDerived: false,
    useStructuredContent: false,
    contextConfig: new ToolContextConfig(),
    listTools: vi.fn(async () => tools),
    callTool: vi.fn(),
    ...extra,
  } as unknown as MCPServer;
}
