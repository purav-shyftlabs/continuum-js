// Port of agents/scrapers.py: three parallel scraper agents (LLM-simulated).
//
// Each agent receives the same niche+location prompt and produces leads from a different source
// perspective. The MCP tool_executor slot is wired but empty -- swap in a real Playwright MCP URL
// to enable actual browser scraping with no code changes.
import { AgentConfig, AgentMemoryConfig, BaseAgent } from "@shyftlabs/continuum-agent";

const NO_MEMORY = new AgentMemoryConfig({ searchMemories: false, storeMemories: false });

function scraper(name: string, instructions: string, model: string): BaseAgent {
  return new BaseAgent({
    name,
    instructions,
    model,
    memoryConfig: NO_MEMORY,
    config: new AgentConfig({ logToSession: false, sessionHistoryTurns: 0, maxTurns: 3 }),
  });
}

export function makeGoogleMapsAgent(model: string, n = 5): BaseAgent {
  return scraper(
    "google-maps-agent",
    `You simulate a Google Maps scraper. Given a niche and location, ` +
      `output exactly ${n} realistic fictional businesses as if scraped from Google Maps. ` +
      "For each business output a line in this exact format:\n" +
      "NAME: <name> | ADDRESS: <address> | PHONE: <phone> | RATING: <X.X> | CATEGORY: <category>\n" +
      "Use plausible but clearly invented data. " +
      "Start your output with the header: [GOOGLE MAPS]",
    model,
  );
}

export function makeLinkedinAgent(model: string, n = 5): BaseAgent {
  return scraper(
    "linkedin-agent",
    `You simulate a LinkedIn company scraper. Given a niche and location, ` +
      `output exactly ${n} realistic fictional companies as if found on LinkedIn. ` +
      "For each company output a line in this exact format:\n" +
      "NAME: <name> | SIZE: <employees> | WEBSITE: <url> | CONTACT: <First Last, Title>\n" +
      "Use plausible but clearly invented data. " +
      "Start your output with the header: [LINKEDIN]",
    model,
  );
}

export function makeWebAgent(model: string, n = 5): BaseAgent {
  return scraper(
    "web-agent",
    `You simulate a general web search scraper. Given a niche and location, ` +
      `output exactly ${n} realistic fictional businesses found via web search. ` +
      "For each business output a line in this exact format:\n" +
      "NAME: <name> | WEBSITE: <url> | EMAIL: <email> | DESCRIPTION: <one sentence>\n" +
      "Use plausible but clearly invented data. " +
      "Start your output with the header: [WEB SEARCH]",
    model,
  );
}
