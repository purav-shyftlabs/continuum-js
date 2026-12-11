// Ported from tests/unit/test_log_content_redaction.py @ continuum 2.1.0 (fa2f7de)
// The message-builder and handoff paths: the assembled prompt is withheld from the log by default
// (FINAL PROMPT keeps its line, loses its content), while the TOOLS line -- each tool's name and
// parameter schema, a system fact -- prints at INFO. The PHI and tool names are generated. The
// filter's own contract is ported in @shyftlabs/continuum-core.
import { LEVELS } from "@shyftlabs/continuum-core";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MessageBuilder } from "../../../src/execution/message-builder.js";
import { BaseAgent, RunContext } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { handoffCall, makeHandoffExecutor, runState, runs } from "./fakes.js";

const phi = fc.stringMatching(/^[A-Z0-9-]{6,30}$/).map((s) => `PATIENT-SSN-${s}`);
const toolName = fc.stringMatching(/^[a-z]{2,8}__[a-z_]{2,12}$/);
const shopTool = (name: string) => ({
  type: "function",
  function: {
    name,
    description: "Search the catalogue",
    parameters: { type: "object", properties: { query: { type: "string" } } },
  },
});

function infoRecords() {
  overrideSettings({ logPromptContent: false });
  const logs = captureLogs({ level: LEVELS.INFO });
  return () =>
    logs.records
      .filter((r) => r.levelno >= LEVELS.INFO)
      .map((r) => [r.levelno, r.getMessage()] as [number, string]);
}

function toolsLine(records: [number, string][]): [number, string] {
  const found = records.filter(([, m]) => m.includes("===== TOOLS ["));
  expect(found.length, "no TOOLS line was emitted").toBeGreaterThan(0);
  return found[0] as [number, string];
}

describe("TestTheRealLeak", () => {
  it("test_an_assembled_prompt_does_not_reach_the_log", async () => {
    await fc.assert(
      fc.asyncProperty(phi, async (secret) => {
        const records = infoRecords();
        const agent = new BaseAgent({ name: "clinic", instructions: "You are a triage bot." });
        await new MessageBuilder().prepareMessages(
          agent,
          secret,
          new RunContext({ runId: "run-abc-123" }),
        );
        const out = records()
          .map(([, m]) => m)
          .join("\n");
        expect(out).not.toBe("");
        expect(out).not.toContain(secret);
        expect(out).toContain("FINAL PROMPT");
      }),
      runs,
    );
  });
});

describe("TestTheToolListPrints", () => {
  it("test_the_agent_s_tool_schemas_print_by_default", async () => {
    await fc.assert(
      fc.asyncProperty(toolName, async (name) => {
        const records = infoRecords();
        const agent = new BaseAgent({ name: "shop", instructions: "hi", tools: [shopTool(name)] });
        await new MessageBuilder().prepareMessages(agent, "find socks", createRunContext());
        const [, line] = toolsLine(records());
        expect(line).toContain(name);
        expect(line).toContain("'query'");
        expect(line).not.toContain("chars>");
      }),
      runs,
    );
  });

  it("test_it_stays_at_info", async () => {
    const records = infoRecords();
    const agent = new BaseAgent({
      name: "shop",
      instructions: "hi",
      tools: [shopTool("shop__search_products")],
    });
    await new MessageBuilder().prepareMessages(agent, "find socks", createRunContext());
    expect(toolsLine(records())[0]).toBe(LEVELS.INFO);
  });

  it("test_the_prompt_beside_it_is_still_withheld", async () => {
    await fc.assert(
      fc.asyncProperty(phi, async (secret) => {
        const records = infoRecords();
        const agent = new BaseAgent({
          name: "shop",
          instructions: "hi",
          tools: [shopTool("shop__search_products")],
        });
        await new MessageBuilder().prepareMessages(agent, secret, createRunContext());
        expect(records().some(([, m]) => m.includes(secret))).toBe(false);
      }),
      runs,
    );
  });

  it("test_a_handoff_target_s_tool_schemas_print_too", async () => {
    await fc.assert(
      fc.asyncProperty(toolName, async (name) => {
        const records = infoRecords();
        const target = new BaseAgent({ name: "shop", instructions: "hi", tools: [shopTool(name)] });
        const { he } = makeHandoffExecutor(target, { messages: [{ role: "user", content: "go" }] });
        await he.executeHandoff(
          new BaseAgent({ name: "front", instructions: "hi" }),
          "shop",
          handoffCall("shop", { reason: "test" }),
          [],
          createRunContext({ sessionId: "sess-1" }),
          runState("front"),
        );
        expect(toolsLine(records())[1]).toContain(name);
      }),
      runs,
    );
  });
});
