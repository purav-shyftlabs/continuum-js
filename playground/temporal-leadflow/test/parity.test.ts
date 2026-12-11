// TS-only: the Python temporal-leadflow app has no tests. Checks the port against vectors generated
// from the real Python app (fixtures/generate_python.py): FakeTwilioMCP tool listing and outputs,
// the RankedLeadList schema prompt, the web app's lead parser and the campaign WorkflowInput.
import { readFileSync } from "node:fs";
import { schemaPrompt } from "@shyftlabs/continuum-llm";
import { describe, expect, it } from "vitest";
import { tryParseLeads } from "../src/app.ts";
import { LeadFlowConfig } from "../src/config.ts";
import { RankedLeadList } from "../src/schemas.ts";
import { buildWorkflowInput } from "../src/temporal/campaign.ts";
import { FakeTwilioMCP } from "../src/tools/mock-twilio.ts";

interface Fixture {
  twilio: {
    tools: unknown[];
    calls: { tool: string; args: Record<string, unknown> | null; result: unknown }[];
  };
  schema_prompt: string;
  leads: { text: string; parsed: unknown }[];
  workflow_inputs: { args: [string, string, string, number]; input: unknown }[];
}

const py = JSON.parse(
  readFileSync(new URL("./fixtures/python.json", import.meta.url), "utf8"),
) as Fixture;

describe("FakeTwilioMCP", () => {
  it("lists the Python tools byte-identically and refuses before connect", async () => {
    const mcp = new FakeTwilioMCP();
    await expect(mcp.listTools()).rejects.toThrow("FakeTwilioMCP not connected");
    await mcp.connect();
    expect(JSON.stringify(await mcp.listTools())).toBe(JSON.stringify(py.twilio.tools));
  });

  it("returns the Python outputs for every generated call", async () => {
    const mcp = new FakeTwilioMCP();
    await mcp.connect();
    expect(py.twilio.calls.length).toBeGreaterThan(100);
    for (const call of py.twilio.calls) {
      expect(await mcp.callTool(call.tool, call.args)).toEqual(call.result);
    }
  });
});

describe("schemas", () => {
  it("RankedLeadList renders the Python schema prompt", () => {
    expect(schemaPrompt(RankedLeadList)).toBe(py.schema_prompt);
  });

  it("tryParseLeads matches web._try_parse_leads (fences, score rounding, total fill)", () => {
    for (const { text, parsed } of py.leads) {
      expect(JSON.stringify(tryParseLeads(text))).toBe(JSON.stringify(parsed));
    }
  });
});

describe("campaign", () => {
  it("buildWorkflowInput matches build_workflow_input().model_dump()", () => {
    for (const { args, input } of py.workflow_inputs) {
      const [niche, location, id, leadsPerSource] = args;
      const cfg = new LeadFlowConfig({ leadsPerSource });
      expect(JSON.stringify(buildWorkflowInput(niche, location, id, cfg))).toBe(
        JSON.stringify(input),
      );
    }
  });
});
