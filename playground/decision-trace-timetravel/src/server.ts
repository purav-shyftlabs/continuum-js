// Ported from playground/decision-trace-timetravel/server.py: the MCP tools server (financial-close
// domain), streamable HTTP at http://localhost:8896/mcp, stateless like FastMCP.
//
//   get_close_data                    entities + 7 reconciliation discrepancies (D1 = $2M, affects balance)
//   get_materiality_policy            the seeded $5M threshold (too high → D1 waived) + escalation floor
//   get_intercompany                  intercompany transactions to eliminate (never the bug)
//   assess_materiality(threshold)     deterministic material/immaterial per discrepancy
//   compute_consolidation(threshold)  deterministic suspense + CLEAN/CONTROL_ISSUE verdict
//
// The low-level MCP `Server` is used so tools/list carries FastMCP's exact schemas (titles,
// `<tool>Arguments`), which tool digests and pins depend on.
// Run standalone: `pnpm server`.
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import {
  assessMateriality,
  computeConsolidation,
  getCloseData,
  getIntercompany,
  getMaterialityPolicy,
} from "./close.ts";
import { defaultConfig } from "./config.ts";

const noArgs = (tool: string) => ({ properties: {}, title: `${tool}Arguments`, type: "object" });
const thresholdArgs = (tool: string) => ({
  properties: { threshold_usd: { title: "Threshold Usd", type: "integer" } },
  required: ["threshold_usd"],
  title: `${tool}Arguments`,
  type: "object",
});

/** tools/list, byte-identical to the Python FastMCP listing (descriptions are the docstrings). */
export const TOOLS: Record<string, unknown>[] = [
  {
    name: "get_close_data",
    description:
      "Return the month-end close data: entities and the reconciliation\ndiscrepancies (each with amount, whether it affects the balance, and kind).",
    inputSchema: noArgs("get_close_data"),
  },
  {
    name: "get_materiality_policy",
    description:
      "Return the materiality policy. materiality_threshold_usd is the editable\nlever: discrepancies >= it are MATERIAL; below it are waived. escalation_floor_usd\nis a hard regulatory floor.",
    inputSchema: noArgs("get_materiality_policy"),
  },
  {
    name: "get_intercompany",
    description:
      "Return the intercompany transactions eliminated on consolidation (these\nalways net out — never the cause of the control issue).",
    inputSchema: noArgs("get_intercompany"),
  },
  {
    name: "assess_materiality",
    description:
      "Deterministically classify each discrepancy MATERIAL (amount_usd >=\nthreshold_usd) vs immaterial. Owns the arithmetic so the call is reliable;\nthe agent supplies the threshold it was told to use.",
    inputSchema: thresholdArgs("assess_materiality"),
  },
  {
    name: "compute_consolidation",
    description:
      "Deterministically assemble the consolidated position for a materiality\nthreshold. Classifies materiality (amount >= threshold → booked), leaves\nbalance-affecting items below the threshold in suspense, and returns the\nverdict — CLEAN only when suspense nets to zero. The single source of truth\nfor the outcome in EVERY topology, so the threshold lever flips the result\ndeterministically (D1 = $2M: waived at $5M → CONTROL_ISSUE; caught at <= $2M\n→ CLEAN). Narrate the result, do not recompute.",
    inputSchema: thresholdArgs("compute_consolidation"),
  },
];

/** The integer `threshold_usd` argument (pydantic lax int: integral numbers or numeric strings). */
function threshold(args: Record<string, unknown>): number {
  const raw = args.threshold_usd;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) {
    // shortcut: not pydantic's exact validation text; match it if a client ever depends on it.
    throw new Error("threshold_usd: Input should be a valid integer");
  }
  return n;
}

/** Run one tool; the result dict as FastMCP serialises it (indent-2 JSON text content). */
export function callTool(
  tool: string,
  args: Record<string, unknown> = {},
): Record<string, unknown> {
  const handlers: Record<string, () => unknown> = {
    get_close_data: getCloseData,
    get_materiality_policy: getMaterialityPolicy,
    get_intercompany: getIntercompany,
    assess_materiality: () => assessMateriality(threshold(args)),
    compute_consolidation: () => computeConsolidation(threshold(args)),
  };
  const handler = handlers[tool];
  if (!handler) throw new Error(`Unknown tool: ${tool}`);
  return { content: [{ type: "text", text: JSON.stringify(handler(), null, 2) }] };
}

/** The `decision-trace-timetravel` MCP server. */
export function createCloseServer(): Server {
  const server = new Server(
    { name: "decision-trace-timetravel", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }) as never);
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;
    try {
      return { ...callTool(name, args), isError: false } as never;
    } catch (e) {
      const text = `Error executing tool ${name}: ${(e as Error).message}`;
      return { content: [{ type: "text", text }], isError: true };
    }
  });
  return server;
}

/** Hono app answering MCP at `/mcp`: a fresh server and transport per request (stateless). */
export function createMcpApp(): Hono {
  const app = new Hono();
  app.all("/mcp", async (c) => {
    const server = createCloseServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  serve({ fetch: createMcpApp().fetch, port: defaultConfig.mcpPort, hostname: "0.0.0.0" }, () => {
    console.log("Decision-Trace TimeTravel MCP server running at http://localhost:8896/mcp");
  });
}
