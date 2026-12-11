// Port of agents/voice.py: voice outreach agents.
//
// voice-agent -- multi-turn BaseAgent with mock Twilio tools. Mid-call CRM queries hand off to
//                crm_lookup with returnToParent=true.
// crm_lookup  -- lightweight agent that interprets CRM tool output and returns a structured note
//                back to the voice agent.
//
// Note: requires OpenAI-compatible models. Gemini rejects function_response messages in handoff
// history when the target agent has no tools defined.
import { AgentConfig, AgentMemoryConfig, BaseAgent, Handoff } from "@shyftlabs/continuum-agent";
import type { ToolExecutor } from "@shyftlabs/continuum-tools";
import { defaultConfig } from "../config.ts";

const NO_MEMORY = new AgentMemoryConfig({ searchMemories: false, storeMemories: false });

type AgentTools = NonNullable<ConstructorParameters<typeof BaseAgent>[0]["tools"]>;

export function makeCrmLookupAgent(model: string): BaseAgent {
  return new BaseAgent({
    name: "crm_lookup",
    instructions:
      "You are a CRM assistant. " +
      "You receive the raw output of a check_availability tool call. " +
      "Parse it and return a one-sentence summary: " +
      "the lead's preferred contact window and any prior interaction notes.",
    model,
    memoryConfig: NO_MEMORY,
    config: new AgentConfig({ logToSession: false, sessionHistoryTurns: 0, maxTurns: 2 }),
  });
}

export function makeVoiceAgent(
  model: string,
  toolExecutor: ToolExecutor | null,
  tools: AgentTools,
): BaseAgent {
  return new BaseAgent({
    name: "voice-agent",
    instructions:
      "You are a voice outreach specialist. " +
      "You receive a ranked list of business leads to call.\n\n" +
      "Process leads ONE AT A TIME. Do NOT batch tool calls across leads. " +
      "Complete the full cycle for lead N before starting lead N+1:\n" +
      "  1. call check_availability for THIS lead only\n" +
      "  2. handoff to crm_lookup (one handoff per lead)\n" +
      "  3. call call_lead for THIS lead with goal='book a 15-minute demo call'\n" +
      "  4. if the transcript shows NO ANSWER or VOICEMAIL, call leave_voicemail\n" +
      "  5. only then move to the next lead\n\n" +
      "After ALL leads are processed, output a final summary with one paragraph per lead: " +
      "lead name, call outcome, and any booked meeting time.",
    model,
    tools,
    toolExecutor,
    handoffs: [
      new Handoff({
        targetAgent: "crm_lookup",
        description:
          "Hand off CRM availability data to crm_lookup for interpretation. " +
          "Use this after calling check_availability to get a clean summary.",
        returnToParent: true,
      }),
    ],
    memoryConfig: NO_MEMORY,
    // Turn budget scales with the number of leads (config.voiceMaxTurns), so capping leads and
    // capping turns cannot drift apart.
    config: new AgentConfig({
      logToSession: false,
      sessionHistoryTurns: 0,
      maxTurns: defaultConfig.voiceMaxTurns,
    }),
    tags: ["voice", "outreach", "leadflow"],
  });
}
