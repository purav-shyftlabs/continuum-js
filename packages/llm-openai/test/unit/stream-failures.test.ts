// TS-only: a stream that breaks after the headers fails like Python's httpx-based SDK: a dropped connection is
// APIConnectionError ("Connection error.") -> LLMServiceUnavailableError, a body that goes silent for
// the request timeout is APITimeoutError ("Request timed out.") -> LLMTimeoutError. Before the fix a
// drop crashed the process (node-fetch called `.emit` on the swapped body) and a silent body hung.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LLMConfig, LLMServiceUnavailableError, LLMTimeoutError } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GeminiProvider, OpenAIProvider } from "../../src/index.js";

const sse = (content: string): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content } }] })}\n\n`;

/** Serve `chunks` as SSE, then drop the socket or go silent. */
async function serve(chunks: string[], end: "drop" | "silent"): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunks) res.write(sse(c));
      if (end === "drop") setTimeout(() => req.socket.destroy(), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

function providers(port: number): [string, OpenAIProvider | GeminiProvider][] {
  const base = `http://127.0.0.1:${port}/v1`;
  const gemini = new GeminiProvider({ apiKey: "k", maxRetries: 0 });
  gemini.client.baseURL = base;
  return [
    ["openai", new OpenAIProvider({ apiKey: "k", apiBase: base, maxRetries: 0 })],
    ["gemini", gemini],
  ];
}

async function run(
  provider: OpenAIProvider | GeminiProvider,
  timeout: number,
): Promise<{ got: string[]; error: unknown; ms: number }> {
  const got: string[] = [];
  const t0 = Date.now();
  try {
    const config = new LLMConfig({ model: "gpt-4o-mini", timeout });
    for await (const c of provider.astream([{ role: "user", content: "hi" }], config)) {
      if (c.content) got.push(c.content);
    }
    return { got, error: null, ms: Date.now() - t0 };
  } catch (error) {
    return { got, error, ms: Date.now() - t0 };
  }
}

const words = fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 4 });

describe("stream failures after the headers", () => {
  it("a dropped connection is LLMServiceUnavailableError('Connection error.')", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (chunks) => {
        const server = await serve(chunks, "drop");
        try {
          for (const [, provider] of providers((server.address() as AddressInfo).port)) {
            const { got, error } = await run(provider, 30);
            expect(got).toEqual(chunks);
            expect(error).toBeInstanceOf(LLMServiceUnavailableError);
            expect(String(error)).toContain("[LLM_SERVICE_UNAVAILABLE] Connection error.");
            expect(String(error)).toContain("Caused by: APIConnectionError");
          }
        } finally {
          server.close();
        }
      }),
      { numRuns: 3 },
    );
  });

  it("a body silent for the request timeout is LLMTimeoutError('Request timed out.')", async () => {
    const server = await serve(["he", "llo"], "silent");
    try {
      const runs = providers((server.address() as AddressInfo).port).map(([, p]) => run(p, 1));
      for (const { got, error, ms } of await Promise.all(runs)) {
        expect(got).toEqual(["he", "llo"]);
        expect(error).toBeInstanceOf(LLMTimeoutError);
        expect(String(error)).toContain("[LLM_TIMEOUT] Request timed out.");
        expect(ms).toBeGreaterThanOrEqual(950);
        expect(ms).toBeLessThan(3000);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
