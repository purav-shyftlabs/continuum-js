// TS-only: playground/decision-trace-timetravel has no Python tests. Checks the port against goldens
// generated from the real Python app: the MCP tools/list and tool results (fixtures/gen_mcp.py),
// every topology's agents, prompts, tools and workflow config (fixtures/gen_agents.py), and the UI
// page, which must be web.py's HTML_PAGE verbatim.
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BUILDERS } from "../src/agents.ts";
import { computeConsolidation, DISCREPANCIES } from "../src/close.ts";
import { callTool, createMcpApp } from "../src/server.ts";
import { bare, selectTools } from "../src/stages.ts";

type Dict = Record<string, unknown>;
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"));
const MCP = fixture("mcp-server.json");
const AGENTS = fixture("agents.json");

describe("close MCP server", () => {
  it("tools/list and every golden call match FastMCP over streamable HTTP", async () => {
    const app = createMcpApp();
    const client = new Client({ name: "parity", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (input, init) => app.fetch(new Request(input, init)),
      }),
    );
    expect(client.getServerVersion()?.name).toBe(MCP.server_name);
    expect((await client.listTools()).tools).toEqual(MCP.tools);
    for (const call of MCP.calls) {
      expect(await client.callTool({ name: call.tool, arguments: call.args })).toEqual(call.result);
    }
    await client.close();
  });

  it("a non-integer threshold is a tool error", () => {
    expect(() => callTool("compute_consolidation", { threshold_usd: "x" })).toThrow(/integer/);
  });

  it("compute_consolidation: CLEAN exactly when the threshold books D1 ($2M)", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1, max: 10_000_000 }), (t) => {
        const r = computeConsolidation(t);
        const d1 = DISCREPANCIES.find((d) => d.id === "D1")?.amount_usd as number;
        expect(r.status).toBe(t <= d1 ? "CLEAN" : "CONTROL_ISSUE");
        expect(r.balanced).toBe(r.suspense_balance_usd === 0);
        expect(r.material_ids).toEqual(
          DISCREPANCIES.filter((d) => d.amount_usd >= t)
            .map((d) => d.id)
            .sort(),
        );
      }),
    );
  });
});

const TOOL_NAMES = MCP.tools.map((t: Dict) => `trace__${t.name}`);
const tools = TOOL_NAMES.map((name: string) => ({
  type: "function",
  function: { name, parameters: {} },
}));

/** The same view of an agent as fixtures/gen_agents.py takes of the Python one. */
function describeAgent(a: Dict): Dict {
  const out: Dict = {
    name: a.name,
    type: (a.constructor as { name: string }).name,
    model: a.model,
    instructions: a.instructions,
    tools: ((a.tools as Dict[]) ?? []).map((t) => (t.function as Dict).name),
    handoffs: ((a.handoffs as Dict[]) ?? []).map((h) => [
      h.targetAgent,
      h.description,
      h.returnToParent,
    ]),
  };
  for (const [py, ts] of [
    ["sequential_config", "sequentialConfig"],
    ["parallel_config", "parallelConfig"],
    ["router_config", "routerConfig"],
    ["scatter_config", "scatterConfig"],
    ["supervised_config", "supervisedConfig"],
  ] as const) {
    if (a[ts]) out[py] = (a[ts] as { toDict(): Dict }).toDict();
  }
  for (const [py, ts] of [
    ["agents", "agents"],
    ["agent", "agent"],
    ["pro_agent", "proAgent"],
    ["con_agent", "conAgent"],
    ["judge_agent", "judgeAgent"],
  ] as const) {
    const sub = a[ts] as Dict | Dict[] | undefined;
    if (Array.isArray(sub)) out[py] = sub.map((s) => s.name);
    else if (sub?.name) out[py] = sub.name;
  }
  if ((a.routes as unknown[] | undefined)?.length) {
    out.routes = (a.routes as { toDict(): Dict }[]).map((r) => r.toDict());
    out.fallback_agent_name = a.fallbackAgentName;
  }
  return out;
}

describe("topologies (agents.py BUILDERS)", () => {
  for (const mode of Object.keys(AGENTS)) {
    it(`${mode} matches the Python builder`, () => {
      const builder = BUILDERS[mode];
      expect(builder).toBeDefined();
      const [entry, agents] = builder?.(tools, null, "openai/gpt-4o") ?? [];
      expect(describeAgent(entry as unknown as Dict)).toEqual(AGENTS[mode].entry);
      expect(agents?.map((a) => describeAgent(a as unknown as Dict))).toEqual(AGENTS[mode].agents);
    });
  }

  it("BUILDERS has the same modes in the same order", () => {
    expect(Object.keys(BUILDERS)).toEqual(Object.keys(AGENTS));
  });

  it("tool selection matches by bare name under any server prefix and throws on a gap", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/), (server) => {
        const named = TOOL_NAMES.map((n: string) => ({
          type: "function" as const,
          function: { name: `${server}__${bare(n)}`, parameters: {} },
        }));
        const picked = selectTools(named, new Set(["compute_consolidation"]));
        expect(picked.map((t) => t.function.name)).toEqual([`${server}__compute_consolidation`]);
        expect(() => selectTools(named, new Set(["nope"]))).toThrow(/No tool matching \["nope"\]/);
      }),
    );
  });
});

describe("UI page", () => {
  it("public/index.html is web.py's HTML_PAGE verbatim", () => {
    const py = readFileSync(
      new URL(
        "../../../reference/continuum-python/playground/decision-trace-timetravel/web.py",
        import.meta.url,
      ),
      "utf8",
    );
    const page = /HTML_PAGE = r"""([\s\S]*?)"""\n/.exec(py)?.[1];
    expect(page).toBeDefined();
    expect(readFileSync(new URL("../public/index.html", import.meta.url), "utf8")).toBe(page);
  });
});
