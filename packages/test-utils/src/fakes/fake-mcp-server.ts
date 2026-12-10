import type { CallToolResult, MCPServer, Tool } from "../pending.js";

export interface FakeMcpServer extends MCPServer {
  readonly connected: boolean;
  readonly callLog: { tool: string; args: Record<string, unknown> }[];
}

/** Duck-typed MCP server for e2e tests (`CalculatorMCPServer` etc.): scripted tools, logged calls. */
export function fakeMcpServer({
  name,
  tools,
  call,
}: {
  name: string;
  tools: Tool[];
  call: (name: string, args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
}): FakeMcpServer {
  const callLog: FakeMcpServer["callLog"] = [];
  let connected = false;
  return {
    name,
    contextConfig: {},
    callLog,
    get connected() {
      return connected;
    },
    async connect() {
      connected = true;
    },
    async cleanup() {
      connected = false;
    },
    async listTools() {
      return tools;
    },
    async callTool(tool, args) {
      const a = args ?? {};
      callLog.push({ tool, args: a });
      return call(tool, a);
    },
  };
}
