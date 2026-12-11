// Ported from tests/unit/test_log_canary.py @ continuum 2.1.0 (fa2f7de)
// The prompt-assembly canaries: the user's input, a retrieved memory, the system instructions and
// an input scanner's reason (which may quote the input) never reach a log line. The text around the
// canary is generated.
import { InputBlockedError } from "@shyftlabs/continuum-core";
import {
  assertClean,
  CANARY,
  captureLogs,
  overrideSettings,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MessageBuilder } from "../../../src/execution/message-builder.js";
import { AgentConfig, BaseAgent, RunContext } from "../../../src/index.js";
import { runs } from "./fakes.js";

const around = fc.stringMatching(/^[a-z ]{0,12}$/);

function logged() {
  overrideSettings({ logPromptContent: false });
  return captureLogs();
}

describe("TestPromptAssembly", () => {
  it("test_the_user_input", async () => {
    await fc.assert(
      fc.asyncProperty(around, around, async (a, b) => {
        const logs = logged();
        const agent = new BaseAgent({ name: "clinic", instructions: "You are a triage bot." });
        await new MessageBuilder().prepareMessages(
          agent,
          `${a}${CANARY}${b}`,
          new RunContext({ runId: "run-1" }),
        );
        assertClean(logs.text(), "message_builder.prepare_messages(input)");
      }),
      runs,
    );
  });

  it("test_a_retrieved_memory", async () => {
    await fc.assert(
      fc.asyncProperty(around, async (a) => {
        const logs = logged();
        const memoryService = { retrieveMemories: async () => [{ memory: `${a}${CANARY}` }] };
        const agent = new BaseAgent({ name: "clinic", instructions: "hi" });
        agent.memoryConfig.searchMemories = true;
        await new MessageBuilder({ memoryService }).prepareMessages(
          agent,
          "hello",
          new RunContext({ runId: "run-2", userId: "u1" }),
        );
        assertClean(logs.text(), "message_builder.prepare_messages(memories)");
      }),
      runs,
    );
  });

  it("test_the_system_instructions", async () => {
    await fc.assert(
      fc.asyncProperty(around, async (a) => {
        const logs = logged();
        const agent = new BaseAgent({
          name: "clinic",
          instructions: `Treat ${a}${CANARY} with care.`,
        });
        await new MessageBuilder().prepareMessages(
          agent,
          "hello",
          new RunContext({ runId: "run-3" }),
        );
        assertClean(logs.text(), "message_builder.prepare_messages(instructions)");
      }),
      runs,
    );
  });
});

describe("TestInputScanner", () => {
  it("test_a_scanner_reason_that_quotes_the_input", async () => {
    const logs = logged();
    const nosyScanner = (text: string): [string, boolean, string | null] => [
      text,
      false,
      `blocked: ${text}`,
    ];
    const agent = new BaseAgent({
      name: "clinic",
      instructions: "hi",
      config: new AgentConfig({ inputScanners: [nosyScanner] }),
    });
    await expect(
      new MessageBuilder().prepareMessages(agent, CANARY, new RunContext({ runId: "run-7" })),
    ).rejects.toBeInstanceOf(InputBlockedError);
    assertClean(logs.text(), "message_builder input scanner reason");
  });
});
