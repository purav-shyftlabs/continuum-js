// TS-only: the real openai SDK driven through an injected fetch (spec 03 WP4 wire test). Checks what
// actually goes on the wire: the timeout in ms, the top-level extra_body merge, the api-version
// header, max_completion_tokens, and SSE streaming back into StreamChunks.

import { pyDeepEqual } from "@shyftlabs/continuum-core";
import { LLMConfig, LLMTimeoutError, type StreamChunk } from "@shyftlabs/continuum-llm";
import { mockFetch } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GeminiProvider, OpenAIProvider } from "../../src/index.js";

const MESSAGES = [{ role: "user", content: "q" }];
const COMPLETION = {
  id: "c1",
  object: "chat.completion",
  created: 0,
  model: "gpt-5-mini",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function recorder(reply: (req: Request) => Response | Promise<Response> = () => json(COMPLETION)) {
  const seen: { req: Request; body: Record<string, unknown> }[] = [];
  const fetch = mockFetch(async (req) => {
    seen.push({ req, body: (await req.clone().json()) as Record<string, unknown> });
    return reply(req);
  });
  return { seen, fetch };
}

// Top-level extra keys that do not collide with the params the provider sets itself.
const extraBody = fc.dictionary(
  fc.stringMatching(/^x_[a-z]{1,8}$/),
  fc.jsonValue({ maxDepth: 2 }),
  { minKeys: 1, maxKeys: 3 },
);

describe("wire", () => {
  it("sends max_completion_tokens, merges extra_body at the top level and sets api-version", async () => {
    await fc.assert(
      fc.asyncProperty(
        extraBody,
        fc.integer({ min: 1, max: 100_000 }),
        async (extra, maxTokens) => {
          const { seen, fetch } = recorder();
          const provider = new OpenAIProvider({
            apiKey: "k",
            apiBase: "https://az.test/openai",
            apiVersion: "2024-10-21",
            maxRetries: 0,
            fetch,
          });
          await provider.acomplete(
            MESSAGES,
            new LLMConfig({ model: "azure/gpt-5-mini", maxTokens, extraBody: extra, timeout: 30 }),
          );
          const { req, body } = seen[0] as (typeof seen)[number];
          expect(new URL(req.url).pathname).toBe("/openai/chat/completions");
          expect(req.headers.get("api-version")).toBe("2024-10-21");
          expect(body).toMatchObject({
            model: "gpt-5-mini",
            max_completion_tokens: maxTokens,
            messages: MESSAGES,
          });
          // JSON carries -0 as 0; Python == treats them as equal.
          for (const [k, v] of Object.entries(extra)) expect(pyDeepEqual(body[k], v), k).toBe(true);
          for (const k of ["max_tokens", "temperature", "extra_body", "timeout"])
            expect(body).not.toHaveProperty(k);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("passes the timeout in milliseconds: a 50 ms reply fits 0.2 s, a hung request times out", async () => {
    const slow = recorder(
      () => new Promise((resolve) => setTimeout(() => resolve(json(COMPLETION)), 50)),
    );
    const ok = new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch: slow.fetch });
    expect(
      (await ok.acomplete(MESSAGES, new LLMConfig({ model: "gpt-4o", timeout: 0.2 }))).content,
    ).toBe("ok");

    const hung = mockFetch(
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const timedOut = new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch: hung });
    const started = performance.now();
    await expect(
      timedOut.acomplete(MESSAGES, new LLMConfig({ model: "gpt-4o", timeout: 0.2 })),
    ).rejects.toBeInstanceOf(LLMTimeoutError);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("streams SSE content deltas and a final finish chunk (OpenAI and Gemini)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 5 }),
        async (parts) => {
          const sse = [
            ...parts.map((p) => ({
              id: "c",
              object: "chat.completion.chunk",
              created: 0,
              model: "m",
              choices: [
                { index: 0, delta: { role: "assistant", content: p }, finish_reason: null },
              ],
            })),
            {
              id: "c",
              object: "chat.completion.chunk",
              created: 0,
              model: "m",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            },
          ]
            .map((c) => `data: ${JSON.stringify(c)}\n\n`)
            .join("");
          for (const make of [
            (f: typeof fetch) => new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch: f }),
            (f: typeof fetch) => new GeminiProvider({ apiKey: "k", maxRetries: 0, fetch: f }),
          ]) {
            const { seen, fetch } = recorder(
              () =>
                new Response(`${sse}data: [DONE]\n\n`, {
                  headers: { "content-type": "text/event-stream" },
                }),
            );
            const out: StreamChunk[] = [];
            for await (const c of make(fetch).astream(MESSAGES, new LLMConfig({ model: "gpt-4o" })))
              out.push(c);
            expect(seen[0]?.body.stream).toBe(true);
            expect(out.slice(0, -1).map((c) => c.content)).toEqual(parts);
            expect(out.at(-1)).toMatchObject({
              finish_reason: "stop",
              is_finished: true,
              content: null,
            });
          }
        },
      ),
      { numRuns: 10 },
    );
  });
});
