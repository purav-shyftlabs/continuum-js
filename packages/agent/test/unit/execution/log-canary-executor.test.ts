// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
// The executor and tool-call canaries: a structured-output validation error (which quotes the
// model's answer) and tool arguments/results never reach a log line; plus the canary's own control.
// The text around the canary is generated. The other classes port with their owning packages.
import { getLogger, logContent } from "@shyftlabs/continuum-core";
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentConfig, BaseAgent, RunContext, ToolService } from "../../../src/index.js";
import { resp, runLoop, runs, scriptedLlm, stateWith } from "./executor-fakes.js";

const around = fc.stringMatching(/^[a-z ]{0,12}$/);

function logged() {
  overrideSettings({ logPromptContent: false });
  return captureLogs();
}

/** An agent whose tool executor answers every call with `returns`. */
function toolAgent(returns: string): BaseAgent {
  const executor = {
    executeToolCalls: async () => [{ role: "tool", content: returns, tool_call_id: "call-1" }],
  };
  return new BaseAgent({ name: "clinic", instructions: "hi", toolExecutor: executor as never });
}

const call = (id: string, args: string) => ({ id, function: { name: "lookup", arguments: args } });

describe("TestToolCalls", () => {
  it("test_tool_arguments", async () => {
    await fc.assert(
      fc.asyncProperty(around, async (a) => {
        const logs = logged();
        await new ToolService().executeToolCall(
          toolAgent("ok"),
          call("call-1", JSON.stringify({ query: `${a}${CANARY}` })),
          new RunContext({ runId: "run-4" }),
        );
        assertClean(logs.text(), "tool_service.execute_tool_call(arguments)");
      }),
      runs,
    );
  });

  it("test_tool_results", async () => {
    await fc.assert(
      fc.asyncProperty(around, async (a) => {
        const logs = logged();
        await new ToolService().executeToolCall(
          toolAgent(`record: ${a}${CANARY}`),
          call("call-2", '{"query": "x"}'),
          new RunContext({ runId: "run-5" }),
        );
        assertClean(logs.text(), "tool_service.execute_tool_call(result)");
      }),
      runs,
    );
  });

  it("test_malformed_tool_arguments", async () => {
    await fc.assert(
      fc.asyncProperty(around, async (a) => {
        const logs = logged();
        await new ToolService().executeToolCall(
          toolAgent("ok"),
          call("call-3", `{"query": "${a}${CANARY}"`), // unterminated JSON
          new RunContext({ runId: "run-6" }),
        );
        assertClean(logs.text(), "tool_service.execute_tool_call(malformed arguments)");
      }),
      runs,
    );
  });
});

describe("TestStructuredOutputFailure", () => {
  it("test_the_validation_error_does_not_carry_the_output", async () => {
    const Review = defineOutputSchema("Review", z.object({ score: z.number() }));
    await fc.assert(
      fc.asyncProperty(around, async (a) => {
        const logs = logged();
        // score must be a number; the model puts a string there, so validation fails and quotes
        // it, on the first answer and on the formatting retry.
        const bad = JSON.stringify({ score: `${a}${CANARY}` });
        const agent = new BaseAgent({
          name: "reviewer",
          instructions: "review",
          config: new AgentConfig({ logToSession: false, inputSanitization: false }),
          outputSchema: Review,
        });
        const response = await runLoop(scriptedLlm(resp(bad)), agent, {
          context: new RunContext({ runId: "run-so" }),
          state: stateWith("reviewer"),
        });
        expect(response.structuredOutput).toBeNull();
        assertClean(logs.text(), "executor structured_output unavailable");
      }),
      runs,
    );
  });
});

describe("TestTheCanaryCatchesALeak", () => {
  it("test_an_unwrapped_value_is_caught", () => {
    const logs = logged();
    getLogger("continuum.probe").info("leaked: %s", CANARY);
    expect(() => assertClean(logs.text(), "control")).toThrow(/logged the user's input/);
  });

  it("test_a_wrapped_value_is_not", () => {
    const logs = logged();
    getLogger("continuum.probe").info("withheld: %s", logContent(CANARY));
    assertClean(logs.text(), "control");
  });
});
