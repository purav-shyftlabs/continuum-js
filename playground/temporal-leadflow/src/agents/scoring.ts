// Port of agents/scoring.py: scoring agent, a BaseAgent with outputSchema RankedLeadList.
//
// The LLM returns valid JSON matching the schema; the runner parses it into a RankedLeadList stored
// in AgentResponse.structuredOutput. The UI reads from the schema directly (no text parsing needed).
import { AgentConfig, AgentMemoryConfig, BaseAgent } from "@shyftlabs/continuum-agent";
import { defaultConfig } from "../config.ts";
import { RankedLeadList } from "../schemas.ts";

const NO_MEMORY = new AgentMemoryConfig({ searchMemories: false, storeMemories: false });

export function makeScoringAgent(model: string): BaseAgent {
  return new BaseAgent({
    name: "scoring-agent",
    instructions:
      "You are a lead scoring specialist. " +
      "You receive raw lead data scraped from multiple sources. " +
      "Deduplicate businesses that appear under similar names across sources. " +
      "Score each unique lead 1-10 based on: " +
      "contact info completeness (3pts), business maturity (3pts), " +
      "outreach accessibility (2pts), description clarity (2pts). " +
      "Rank leads from highest score to lowest, then return ONLY the top " +
      `${defaultConfig.outreachLeads}. ` +
      "The 'sources' field lists which scrapers found the business " +
      "(google-maps-agent, linkedin-agent, web-agent). " +
      "Write a one-sentence outreach_hook for each lead.\n\n" +
      "Return ONLY a raw JSON object with NO markdown fences, NO explanation. " +
      "Use this exact structure:\n" +
      '{{"niche": "<business niche>", "location": "<city>", "total": <count>, ' +
      '"leads": [{{"rank": 1, "name": "...", "address": "...", "phone": "...", ' +
      '"website": "...", "description": "...", "score": 8, "score_reason": "...", ' +
      '"outreach_hook": "...", "sources": ["google-maps-agent"]}}]}}',
    model,
    outputSchema: RankedLeadList,
    memoryConfig: NO_MEMORY,
    config: new AgentConfig({ logToSession: false, sessionHistoryTurns: 0, maxTurns: 3 }),
    tags: ["scoring", "leadflow"],
  });
}
