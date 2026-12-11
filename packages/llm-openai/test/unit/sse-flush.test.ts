// TS-only: openai@4 holds each SSE event until the next bytes arrive (its iterSSEChunks misses a
// `\n\n` that ends the buffer); flushSseOn makes every event reach us as soon as it is received.
import http from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { Stream } from "openai/streaming";
import { describe, expect, it } from "vitest";
import { flushSseEvents } from "../../src/openai-common.js";
import { OpenAIProvider } from "../../src/openai-provider.js";

const sse = (content: string): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content } }] })}\n\n`;

describe("SSE events are delivered without waiting for the next chunk", () => {
  it("yields the first chunk before the server sends the second", async () => {
    let gotFirst: () => void = () => {};
    const firstSeen = new Promise<void>((r) => {
      gotFirst = r;
    });
    let secondSent = false;
    const server = http.createServer(async (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse("a"));
      // Without the fix the client cannot see "a" until more bytes arrive; give up after 1 s.
      await Promise.race([firstSeen, new Promise((r) => setTimeout(r, 1000))]);
      secondSent = true;
      res.end(`${sse("b")}data: [DONE]\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as AddressInfo;
      // Global fetch: plain http (the shared agent is https-only); the wrapper sits on any fetch.
      const provider = new OpenAIProvider({
        apiKey: "k",
        apiBase: `http://127.0.0.1:${port}/v1`,
        fetch: (input, init) => globalThis.fetch(input, init),
      });
      const stream = await provider.client.chat.completions.create({
        model: "m",
        messages: [],
        stream: true,
      });
      const seen: { content: string | null | undefined; secondSent: boolean }[] = [];
      for await (const chunk of stream) {
        seen.push({ content: chunk.choices[0]?.delta.content, secondSent });
        gotFirst();
      }
      expect(seen).toEqual([
        { content: "a", secondSent: false },
        { content: "b", secondSent: true },
      ]);
    } finally {
      server.close();
    }
  });

  it("parses to the same events as the unsplit body, for any chunking", async () => {
    const event = fc.oneof(
      fc.integer().map((n) => `data: ${n}\n\n`),
      fc.constantFrom(
        "data: 1\r\n\r\n",
        "event: e\ndata: 2\n\n",
        ": ping\n\n",
        "\n",
        "data: 3\r\r",
      ),
    );
    const parse = async (chunks: Uint8Array[], flush: boolean): Promise<unknown[]> => {
      async function* body(): AsyncGenerator<Uint8Array> {
        yield* chunks;
      }
      const res = { body: flush ? flushSseEvents(body()) : body() } as never;
      const out: unknown[] = [];
      for await (const e of Stream.fromSSEResponse(res, new AbortController())) out.push(e);
      return out;
    };
    await fc.assert(
      fc.asyncProperty(
        fc.array(event, { maxLength: 8 }),
        fc.array(fc.nat()),
        async (events, cuts) => {
          const bytes = new TextEncoder().encode(events.join(""));
          const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort(
            (a, b) => a - b,
          );
          const chunks = [0, ...points, bytes.length]
            .slice(0, -1)
            .map((p, i, a) => bytes.slice(p, a[i + 1] ?? bytes.length));
          expect(await parse(chunks, true)).toEqual(await parse([bytes], false));
        },
      ),
    );
  });
});
