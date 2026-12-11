// TS-only: connection reuse for the OpenAI SDK clients (no Python counterpart; httpx pools itself).
import https from "node:https";
import { describe, expect, it } from "vitest";
import { GeminiProvider } from "../../src/gemini-provider.js";
import { sharedHttpAgent } from "../../src/openai-common.js";
import { OpenAIProvider } from "../../src/openai-provider.js";

describe("shared http agent", () => {
  it("keeps sockets alive and gives each address 1 s to connect", () => {
    expect(sharedHttpAgent).toBeInstanceOf(https.Agent);
    const agent = sharedHttpAgent as https.Agent & { options: Record<string, unknown> };
    expect(agent.options.keepAlive).toBe(true);
    expect(agent.options.autoSelectFamilyAttemptTimeout).toBe(1000);
  });

  it("is the same agent for every provider instance, so connections are reused across calls", () => {
    const clients = [
      new OpenAIProvider({ apiKey: "k" }).client,
      new OpenAIProvider({ apiKey: "k", apiBase: "https://gateway.example/v1" }).client,
      new GeminiProvider({ apiKey: "k" }).client,
    ];
    for (const c of clients)
      expect((c as unknown as { httpAgent: unknown }).httpAgent).toBe(sharedHttpAgent);
  });
});
