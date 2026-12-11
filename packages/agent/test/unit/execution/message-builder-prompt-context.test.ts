// TS-only: The runner builds the system prompt without a RunContext, as Python's message_builder.py
// (`agent.system_prompt`) does: modifiers get null and run metadata never fills a template slot.
// docs/agent.md and AGENTS.md document this; the test keeps the docs honest.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentConfig, AgentMemoryConfig, BaseAgent } from "../../../src/index.js";
import { createRunContext } from "../../../src/utils/context-utils.js";
import { makeBuilder, runs, words } from "./fakes.js";

describe("system prompt resolved without a RunContext", () => {
  it("modifiers receive null and run ids/metadata do not reach the prompt", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, words, async (tier, userId, sessionId) => {
        const seen: unknown[] = [];
        const agent = new BaseAgent({
          name: "adaptive",
          instructions: "Tier {tier} user [{user_id}] session [{session_id}]",
          config: new AgentConfig({ inputSanitization: false, injectionDetection: false }),
          memoryConfig: new AgentMemoryConfig({ searchMemories: false }),
          instructionModifiers: [
            (prompt, ctx) => {
              seen.push(ctx);
              return prompt;
            },
          ],
        });
        const ctx = createRunContext({ userId, sessionId });
        ctx.metadata.tier = tier;
        const { builder } = makeBuilder();
        const [messages] = await builder.prepareMessages(agent, "hi", ctx);
        const system = String(messages.find((m) => m.role === "system")?.content);
        expect(system).toContain("Tier {tier} user [] session []");
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((c) => c === null)).toBe(true);
      }),
      runs,
    );
  });
});
