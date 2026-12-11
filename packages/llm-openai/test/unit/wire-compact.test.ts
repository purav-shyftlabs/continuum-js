// TS-only: request bodies go on the wire as compact JSON, like Python's SDK (httpx: separators (",", ":"),
// ensure_ascii=False). openai@4 alone indents them by 2 (18-40 % more bytes).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { OpenAIProvider } from "../../src/index.js";

const COMPLETION = {
  id: "c1",
  object: "chat.completion",
  created: 0,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

describe("wire body", () => {
  it("is compact JSON with a matching content-length", async () => {
    const seen: { raw: Buffer; length: string | undefined }[] = [];
    const server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d: Buffer) => parts.push(d));
      req.on("end", () => {
        seen.push({ raw: Buffer.concat(parts), length: req.headers["content-length"] });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(COMPLETION));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as AddressInfo;
      const provider = new OpenAIProvider({ apiKey: "k", apiBase: `http://127.0.0.1:${port}/v1` });
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.string({ unit: "grapheme" }), { minLength: 1, maxLength: 3 }),
          async (contents) => {
            seen.length = 0;
            const messages = contents.map((content) => ({ role: "user", content }));
            await provider.acomplete(messages, new LLMConfig({ model: "gpt-4o-mini" }));
            const { raw, length } = seen[0] as { raw: Buffer; length: string | undefined };
            const text = raw.toString("utf8");
            const body = JSON.parse(text) as { messages: unknown };
            expect(text).toBe(JSON.stringify(body));
            expect(body.messages).toEqual(messages);
            expect(length).toBe(String(raw.length));
          },
        ),
        { numRuns: 20 },
      );
    } finally {
      server.close();
    }
  });
});
