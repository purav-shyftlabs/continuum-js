// TS-only: a stream that breaks after the headers fails like Python's anthropic SDK (httpx): a dropped
// connection is APIConnectionError ("Connection error.") -> LLMServiceUnavailableError, a body silent
// for the request timeout is APITimeoutError ("Request timed out.") -> LLMTimeoutError.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LLMConfig, LLMServiceUnavailableError, LLMTimeoutError } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../../src/anthropic-provider.js";

const sse = (event: string, data: Record<string, unknown>): string =>
  `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
const START = sse("message_start", {
  message: {
    id: "m",
    type: "message",
    role: "assistant",
    model: "claude-x",
    content: [],
    stop_reason: null,
    usage: { input_tokens: 1, output_tokens: 0 },
  },
});
const BLOCK = sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
const delta = (text: string): string =>
  sse("content_block_delta", { index: 0, delta: { type: "text_delta", text } });

const bodies: { raw: string; length: string | undefined }[] = [];

async function serve(chunks: string[], end: "drop" | "silent"): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => {
      raw += d;
    });
    req.on("end", () => {
      bodies.push({ raw, length: req.headers["content-length"] });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(START + BLOCK);
      for (const c of chunks) res.write(delta(c));
      if (end === "drop") setTimeout(() => req.socket.destroy(), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

async function run(port: number, timeout: number) {
  const provider = new AnthropicProvider({ apiKey: "k", maxRetries: 0 });
  provider.client.baseURL = `http://127.0.0.1:${port}`;
  const got: string[] = [];
  const t0 = Date.now();
  try {
    const config = new LLMConfig({ model: "claude-x", timeout });
    for await (const c of provider.astream([{ role: "user", content: "hi" }], config)) {
      if (c.content) got.push(c.content);
    }
    return { got, error: null as unknown, ms: Date.now() - t0 };
  } catch (error) {
    return { got, error, ms: Date.now() - t0 };
  }
}

describe("stream failures after the headers", () => {
  it("a dropped connection is LLMServiceUnavailableError('Connection error.')", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 4 }),
        async (chunks) => {
          const server = await serve(chunks, "drop");
          try {
            const { got, error } = await run((server.address() as AddressInfo).port, 30);
            expect(got).toEqual(chunks);
            expect(error).toBeInstanceOf(LLMServiceUnavailableError);
            expect(String(error)).toContain("[LLM_SERVICE_UNAVAILABLE] Connection error.");
            // Compact JSON on the wire, like Python's SDK (the SDK alone indents by 2).
            const { raw, length } = bodies.at(-1) as { raw: string; length: string | undefined };
            expect(raw).toBe(JSON.stringify(JSON.parse(raw)));
            expect(length).toBe(String(Buffer.byteLength(raw)));
          } finally {
            server.close();
          }
        },
      ),
      { numRuns: 3 },
    );
  });

  it("a body silent for the request timeout is LLMTimeoutError('Request timed out.')", async () => {
    const server = await serve(["he", "llo"], "silent");
    try {
      const { got, error, ms } = await run((server.address() as AddressInfo).port, 1);
      expect(got).toEqual(["he", "llo"]);
      expect(error).toBeInstanceOf(LLMTimeoutError);
      expect(String(error)).toContain("[LLM_TIMEOUT] Request timed out.");
      expect(ms).toBeGreaterThanOrEqual(950);
      expect(ms).toBeLessThan(3000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
