// Ported from playground/headroom-compression-incident-desk/server.py @ continuum 2.1.0.
//
// Incident Desk MCP server (streamable HTTP). Run standalone: `pnpm server` (serves
// http://localhost:8921/mcp). Each tool emits ONE payload shape that exercises a specific Headroom
// path (see data.ts):
//   * fetch_logs(service)     ~900 plain-text log lines → LogCompressor (lossy) + CCR marker.
//   * query_orders_db(status) 43 uniform JSON rows → SmartCrusher lossless schema+CSV reformat.
//   * search_runbooks(query)  20 grep-style search results → SearchCompressor (lossy) + CCR.
//   * read(path)              service config file. `read` is on Headroom's DEFAULT_EXCLUDE_TOOLS
//                             ("disk is the source of truth") → passes through UNTOUCHED.
//   * write(path, content)    edits the same file. Named `write` so Headroom's
//                             ReadLifecycleManager sees a mutation: a prior read(path) becomes
//                             STALE and is replaced with a marker + CCR hash (scenario 11).
//   * fetch_postmortem(id)    ~6,000 words of prose → Kompress candidate (scenario 9).
// Nothing here imports Continuum or Headroom: a tool server is just tools. The listing (names,
// descriptions, schemas) is byte-identical to the Python FastMCP server, so it is declared as
// JSON rather than derived from zod.
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { pyReprStr } from "@shyftlabs/continuum-core";
import { Hono } from "hono";
import {
  formatRunbookResults,
  generateFailedOrders,
  generateLogs,
  generatePostmortem,
  SERVICE_YAML,
} from "./data.ts";

export const SERVER_NAME = "incident-desk";
export const MCP_PORT = 8921;

const strParam = (title: string, dflt?: string): Record<string, string> =>
  dflt === undefined ? { title, type: "string" } : { default: dflt, title, type: "string" };

function tool(
  name: string,
  description: string,
  properties: Record<string, Record<string, string>>,
  stringResult = true,
): Tool {
  const required = Object.keys(properties).filter((k) => !("default" in (properties[k] ?? {})));
  return {
    name,
    description,
    inputSchema: {
      properties,
      ...(required.length ? { required } : {}),
      title: `${name}Arguments`,
      type: "object",
    },
    ...(stringResult
      ? {
          outputSchema: {
            properties: { result: { title: "Result", type: "string" } },
            required: ["result"],
            title: `${name}Output`,
            type: "object",
          },
        }
      : {}),
  };
}

/** The tool listing, byte-identical to the Python FastMCP server's. */
export const TOOLS: Tool[] = [
  tool(
    "fetch_logs",
    "Fetch the application logs for a service during the incident window.\n\nValid services: 'checkout-api', 'payments-svc'. Returns the raw log text\n(~4,000 lines).\n",
    { service: strParam("Service", "checkout-api") },
  ),
  tool(
    "query_orders_db",
    "Query the orders database for orders in the incident window, filtered\nby status. Currently only status='failed' returns rows.",
    { status: strParam("Status", "failed") },
    false,
  ),
  tool(
    "search_runbooks",
    "Semantic search over the internal runbook library. Returns the top 20\nresults with relevance scores and snippets (text format).",
    { query: strParam("Query") },
  ),
  tool("read", "Read a configuration file from the service repo. Available: service.yaml.", {
    path: strParam("Path", "service.yaml"),
  }),
  tool(
    "write",
    "Write an updated configuration file back to the service repo. Available:\nservice.yaml. Use after read() to apply a config change (e.g. raise the DB\nconnection-pool size to remediate the incident).",
    { path: strParam("Path", "service.yaml"), content: strParam("Content", "") },
  ),
  tool(
    "fetch_postmortem",
    "Fetch the full postmortem document for an incident (prose, ~6k words).\nAvailable: INC-2417.",
    { incident_id: strParam("Incident Id", "INC-2417") },
  ),
];

const POOL_RE = /pool_max_size\s*:\s*(\d+)/;

/**
 * Best-effort edit of the in-memory config so re-reads are consistent. If the incoming content
 * has a pool_max_size, patch that single line (keeps the file full-size, so the STALE compression
 * still has a >512-byte read to crush); else, if it looks like a whole config, replace wholesale.
 */
export function applyConfigEdit(current: string, content: string): string {
  const m = POOL_RE.exec(content);
  if (m) return current.replace(/(pool_max_size\s*:\s*)\d+/g, `$1${m[1]}`);
  if (content.includes("service:") && content.includes("database:")) return content;
  return current; // nothing recognizable: leave the file as-is
}

// Python's `path.strip().lstrip("./")` strips any run of '.' and '/' characters.
const normPath = (p: string): string => p.trim().replace(/^[./]+/, "");

/** Python's str.strip() whitespace subset. */
const strip = (s: string): string => s.trim();

/**
 * The tool implementations over one mutable copy of service.yaml. read() returns the current
 * state and write() edits it: the STALE marker tells the model to re-read, so a write that did not
 * change a re-read would loop the model forever.
 */
export function createTools(): (name: string, args: Record<string, unknown>) => unknown {
  let serviceYaml = SERVICE_YAML;
  const arg = (args: Record<string, unknown>, key: string, dflt: string): string =>
    String(args[key] ?? dflt);
  return (name, args) => {
    switch (name) {
      case "fetch_logs": {
        const service = strip(arg(args, "service", "checkout-api")).toLowerCase();
        if (service !== "checkout-api" && service !== "payments-svc")
          return `Unknown service ${pyReprStr(service)}. Valid: checkout-api, payments-svc.`;
        return generateLogs(service);
      }
      case "query_orders_db": {
        if (strip(arg(args, "status", "failed")).toLowerCase() !== "failed")
          return { count: 0, orders: [], note: "only status='failed' has rows in this window" };
        const orders = generateFailedOrders();
        return { count: orders.length, status_filter: "failed", orders };
      }
      case "search_runbooks":
        // Text, not JSON: Headroom's search path compresses grep-style text.
        return formatRunbookResults(arg(args, "query", ""));
      case "read": {
        const path = arg(args, "path", "service.yaml");
        if (normPath(path) !== "service.yaml")
          return `File not found: ${pyReprStr(path)}. Available: service.yaml`;
        return serviceYaml;
      }
      case "write": {
        const path = arg(args, "path", "service.yaml");
        const content = arg(args, "content", "");
        if (normPath(path) !== "service.yaml")
          return `File not found: ${pyReprStr(path)}. Available: service.yaml`;
        serviceYaml = applyConfigEdit(serviceYaml, content);
        const m = POOL_RE.exec(serviceYaml);
        const now = m ? ` pool_max_size is now ${m[1]}.` : "";
        return `Wrote ${[...content].length} bytes to ${path}. Change applied.${now}`;
      }
      case "fetch_postmortem": {
        const id = arg(args, "incident_id", "INC-2417");
        if (strip(id).toUpperCase() !== "INC-2417")
          return `No postmortem found for ${pyReprStr(id)}. Available: INC-2417`;
        return generatePostmortem();
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  };
}

/** FastMCP's result shape: a str is text + `{result}`, a dict is indented JSON text only. */
function toResult(value: unknown): CallToolResult {
  if (typeof value === "string")
    return {
      content: [{ type: "text", text: value }],
      structuredContent: { result: value },
      isError: false,
    };
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError: false };
}

/** A Hono app serving the tools at `/mcp` (stateless streamable HTTP: one transport per request). */
export function createMcpApp(): Hono {
  const call = createTools();
  const app = new Hono();
  app.all("/mcp", async (c) => {
    const server = new Server(
      { name: SERVER_NAME, version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, (req) => {
      try {
        return toResult(call(req.params.name, req.params.arguments ?? {}));
      } catch (e) {
        return { content: [{ type: "text", text: String(e) }], isError: true };
      }
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  serve({ fetch: createMcpApp().fetch, port: MCP_PORT, hostname: "0.0.0.0" });
  console.log("Incident Desk MCP server running at http://localhost:8921/mcp");
}
