// TS-only: importing `shyftlabs-continuum-ts` alone sets everything up, as `import continuum` does in
// Python: the LLM providers, the "redis" session provider and the "mem0" memory provider are
// registered, and `new AgentRunner().run(...)` works with no other import. The LLM is a local HTTP
// stub (OPENAI_BASE_URL), so nothing leaves the machine.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let server: Server;
let reply = "";
const requests: Record<string, unknown>[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString();
    });
    req.on("end", () => {
      requests.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-stub",
          object: "chat.completion",
          created: 0,
          model: "gpt-4o-mini",
          choices: [
            { index: 0, finish_reason: "stop", message: { role: "assistant", content: reply } },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A fresh module graph (no registration left over from other tests) with a stub-only env. */
async function freshUmbrella() {
  vi.resetModules();
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("OPENAI_API_KEY", "sk-test-stub");
  vi.stubEnv("OPENAI_BASE_URL", `http://127.0.0.1:${port}/v1`);
  vi.stubEnv("SMART_GATEWAY_URL", "");
  vi.stubEnv("MEMORY_ENABLED", "false");
  vi.stubEnv("LANGFUSE_ENABLED", "false");
  const umbrella = await import("shyftlabs-continuum-ts");
  // Same module graph as the umbrella's, so these see its registrations.
  const llm = await import("@shyftlabs/continuum-llm");
  const session = await import("@shyftlabs/continuum-session");
  const memory = await import("@shyftlabs/continuum-memory");
  return { umbrella, llm, session, memory };
}

describe("shyftlabs-continuum-ts auto-registration", () => {
  it("registers the OpenAI, Gemini, Gateway and Anthropic providers and the storage backends", async () => {
    const { llm, session, memory } = await freshUmbrella();
    const reg = llm.__registryForTests;
    for (const prefix of ["gemini/", "google/", "claude/", "anthropic/", "claude-"]) {
      expect(reg.providers.has(prefix), prefix).toBe(true);
      expect(reg.builtinPrefixes.has(prefix), prefix).toBe(true);
    }
    expect(reg.defaultFactory).not.toBeNull();
    expect(session.listProviders()).toContain("redis");
    expect(memory.listProviders()).toContain("mem0");
  });

  it("runs an agent with no import but the umbrella", async () => {
    const { umbrella } = await freshUmbrella();
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
        fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/),
        async (content, name) => {
          reply = content;
          requests.length = 0;
          const agent = new umbrella.BaseAgent({ name, instructions: "Be brief." });
          const resp = await new umbrella.AgentRunner().run(agent, "hello");
          expect(resp.content).toBe(content);
          expect(requests).toHaveLength(1);
          expect(JSON.stringify(requests[0]?.messages)).toContain("hello");
        },
      ),
      { numRuns: 5 },
    );
  });
});
