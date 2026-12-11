// TS-only: @anthropic-ai/sdk 0.36 holds each SSE event until the next bytes arrive (its
// iterSSEChunks misses a `\n\n` that ends the buffer); flushSseOn delivers each event on receipt.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../../src/anthropic-provider.js";

const sse = (event: string, data: Record<string, unknown>): string =>
  `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
const delta = (text: string): string =>
  sse("content_block_delta", { index: 0, delta: { type: "text_delta", text } });

describe("SSE events are delivered without waiting for the next chunk", () => {
  it("yields the first delta before the server sends the second", async () => {
    let gotFirst: () => void = () => {};
    const firstSeen = new Promise<void>((r) => {
      gotFirst = r;
    });
    let secondSent = false;
    const server = http.createServer(async (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(delta("a"));
      // Without the fix the client cannot see "a" until more bytes arrive; give up after 1 s.
      await Promise.race([firstSeen, new Promise((r) => setTimeout(r, 1000))]);
      secondSent = true;
      res.end(`${delta("b")}${sse("message_stop", {})}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as AddressInfo;
      const provider = new AnthropicProvider({ apiKey: "k" });
      const stream = await provider.client.messages.create(
        { model: "m", max_tokens: 1, messages: [], stream: true },
        { path: `http://127.0.0.1:${port}/v1/messages` },
      );
      const seen: { text: string; secondSent: boolean }[] = [];
      for await (const ev of stream) {
        if (ev.type !== "content_block_delta" || ev.delta.type !== "text_delta") continue;
        seen.push({ text: ev.delta.text, secondSent });
        gotFirst();
      }
      expect(seen).toEqual([
        { text: "a", secondSent: false },
        { text: "b", secondSent: true },
      ]);
    } finally {
      server.close();
    }
  });
});
