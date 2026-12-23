// TS-only: multimodal content parts and reasoningEffort on the OpenAI and Gemini wire (the real
// openai SDK through an injected fetch): mapping, boundary validation before any request, and the
// per-model retry without reasoning_effort.
import {
  InvalidContentPartError,
  LLMConfig,
  LLMInvalidRequestError,
  type ReasoningEffort,
} from "@shyftlabs/continuum-llm";
import { mockFetch } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { GeminiProvider, OpenAIProvider } from "../../src/index.js";
import { toSdkCall } from "../../src/openai-common.js";

const COMPLETION = {
  id: "c1",
  object: "chat.completion",
  created: 0,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const SSE =
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n` +
  "data: [DONE]\n\n";

type Reply = { status: number; body?: unknown };
/** A fetch that records each JSON body and answers from `replies` (then 200s). */
function recorder(replies: (body: Record<string, unknown>) => Reply | null = () => null) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = mockFetch(async (req) => {
    const body = (await req.clone().json()) as Record<string, unknown>;
    bodies.push(body);
    const r = replies(body);
    if (r) {
      return new Response(JSON.stringify(r.body ?? { error: { message: "bad" } }), {
        status: r.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (body.stream) return new Response(SSE, { headers: { "content-type": "text/event-stream" } });
    return new Response(JSON.stringify(COMPLETION), {
      headers: { "content-type": "application/json" },
    });
  });
  return { bodies, fetch };
}

const effort = fc.constantFrom<ReasoningEffort>("minimal", "low", "medium", "high");
const PARTS = [
  { type: "text", text: "what is this?" },
  { type: "image", data: "iVBORw0K", media_type: "image/png" },
  { type: "file", data: "JVBERi0x", media_type: "application/pdf" },
];
const WIRE_PARTS = [
  { type: "text", text: "what is this?" },
  { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0K" } },
  {
    type: "file",
    file: { file_data: "data:application/pdf;base64,JVBERi0x", filename: "document.pdf" },
  },
];

beforeEach(() => {
  GeminiProvider.reasoningUnsupported.clear();
  OpenAIProvider.unsupportedParams.clear();
});

async function drain(gen: AsyncGenerator<unknown>): Promise<void> {
  for await (const _ of gen) void _;
}

describe("toSdkCall", () => {
  it("passes messages without media parts through as the same array", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            role: fc.constantFrom("user", "assistant", "system"),
            content: fc.oneof(
              fc.string(),
              fc.constant(null),
              fc.array(fc.record({ type: fc.constant("text"), text: fc.string() })),
            ),
          }),
        ),
        (messages) => {
          expect(toSdkCall(messages, { model: "gpt-4o" }).params.messages).toBe(messages);
        },
      ),
    );
  });

  it("maps only the messages holding media; the others stay the same objects", () => {
    const sys = { role: "system", content: "s" };
    const out = toSdkCall([sys, { role: "user", content: PARTS }, null], { model: "m" }).params
      .messages as unknown[];
    expect(out[0]).toBe(sys);
    expect(out[1]).toEqual({ role: "user", content: WIRE_PARTS });
    expect(out[2]).toBeNull();
  });
});

describe("OpenAI wire", () => {
  it("maps parts and leaves string messages alone", async () => {
    const { bodies, fetch } = recorder();
    const p = new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch });
    await p.acomplete(
      [
        { role: "system", content: "sys" },
        { role: "user", content: PARTS as never },
      ],
      new LLMConfig({ model: "gpt-4o" }),
    );
    expect(bodies[0]?.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: WIRE_PARTS },
    ]);
  });

  it("throws InvalidContentPartError as is, before any request, for bad parts or media off a user message", async () => {
    const bad: [string, unknown[]][] = [
      ["user", [{ type: "image", url: "file:///etc/passwd" }]],
      ["user", [{ type: "image", data: "!!", media_type: "image/png" }]],
      ["assistant", PARTS],
    ];
    for (const [role, content] of bad) {
      const { bodies, fetch } = recorder();
      const p = new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch });
      const config = new LLMConfig({ model: "gpt-4o" });
      const msgs = [{ role, content }] as never;
      await expect(p.acomplete(msgs, config)).rejects.toBeInstanceOf(InvalidContentPartError);
      await expect(drain(p.astream(msgs, config))).rejects.toBeInstanceOf(InvalidContentPartError);
      expect(bodies).toHaveLength(0);
    }
  });

  it("sends reasoning_effort only when set", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(effort, { nil: null }), async (e) => {
        const { bodies, fetch } = recorder();
        const p = new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch });
        await p.acomplete(
          [{ role: "user", content: "q" }],
          new LLMConfig({ model: "gpt-5-mini", reasoningEffort: e }),
        );
        if (e === null) expect(bodies[0]).not.toHaveProperty("reasoning_effort");
        else expect(bodies[0]?.reasoning_effort).toBe(e);
      }),
      { numRuns: 12 },
    );
  });

  it("a model rejecting reasoning_effort is retried without it, remembered for that model only", async () => {
    const reject = (b: Record<string, unknown>): Reply | null =>
      b.model === "gpt-4o" && "reasoning_effort" in b
        ? {
            status: 400,
            body: {
              error: {
                message: "Unsupported parameter",
                type: "invalid_request_error",
                param: "reasoning_effort",
                code: "unsupported_parameter",
              },
            },
          }
        : null;
    const { bodies, fetch } = recorder(reject);
    const p = new OpenAIProvider({ apiKey: "k", maxRetries: 0, fetch });
    const call = (model: string) =>
      p.acomplete(
        [{ role: "user", content: "q" }],
        new LLMConfig({ model, reasoningEffort: "low" }),
      );
    await call("gpt-4o");
    await call("gpt-4o");
    await call("gpt-5-mini");
    expect(bodies.map((b) => [b.model, "reasoning_effort" in b])).toEqual([
      ["gpt-4o", true],
      ["gpt-4o", false],
      ["gpt-4o", false],
      ["gpt-5-mini", true],
    ]);
  });
});

describe("Gemini wire (OpenAI-compatible)", () => {
  it("maps inline images and forwards reasoning_effort", async () => {
    await fc.assert(
      fc.asyncProperty(effort, async (e) => {
        const { bodies, fetch } = recorder();
        const p = new GeminiProvider({ apiKey: "k", maxRetries: 0, fetch });
        await p.acomplete(
          [{ role: "user", content: PARTS.slice(0, 2) as never }],
          new LLMConfig({ model: "gemini/gemini-2.5-flash", reasoningEffort: e }),
        );
        expect(bodies[0]?.messages).toEqual([{ role: "user", content: WIRE_PARTS.slice(0, 2) }]);
        expect(bodies[0]?.reasoning_effort).toBe(e);
      }),
      { numRuns: 8 },
    );
  });

  it("refuses file parts and remote image URLs before any request", async () => {
    for (const content of [PARTS, [{ type: "image", url: "https://x.test/a.png" }]]) {
      const { bodies, fetch } = recorder();
      const p = new GeminiProvider({ apiKey: "k", maxRetries: 0, fetch });
      await expect(
        p.acomplete(
          [{ role: "user", content }] as never,
          new LLMConfig({ model: "gemini/gemini-2.5-flash" }),
        ),
      ).rejects.toThrow(/Gemini/);
      expect(bodies).toHaveLength(0);
    }
  });

  it("a 400 while reasoning_effort is set retries once without it; the model is remembered only on success", async () => {
    let failAll = false;
    const reject = (b: Record<string, unknown>): Reply | null =>
      b.model === "gemini-2.0-flash" && ("reasoning_effort" in b || failAll)
        ? {
            status: 400,
            body: [
              {
                error: {
                  code: 400,
                  message: "Thinking is not supported",
                  status: "INVALID_ARGUMENT",
                },
              },
            ],
          }
        : null;
    const { bodies, fetch } = recorder(reject);
    const p = new GeminiProvider({ apiKey: "k", maxRetries: 0, fetch });
    const cfg = (model: string) =>
      new LLMConfig({ model: `gemini/${model}`, reasoningEffort: "high" });
    const msgs = [{ role: "user", content: "q" }] as never;

    // Both attempts fail: the original error surfaces and nothing is remembered.
    failAll = true;
    await expect(p.acomplete(msgs, cfg("gemini-2.0-flash"))).rejects.toBeInstanceOf(
      LLMInvalidRequestError,
    );
    expect(GeminiProvider.reasoningUnsupported.size).toBe(0);
    expect(bodies.map((b) => "reasoning_effort" in b)).toEqual([true, false]);

    // The retry succeeds: remembered for this model, which then never sends it again.
    failAll = false;
    bodies.length = 0;
    await p.acomplete(msgs, cfg("gemini-2.0-flash"));
    await drain(p.astream(msgs, cfg("gemini-2.0-flash")));
    await p.acomplete(msgs, cfg("gemini-2.5-flash"));
    expect(bodies.map((b) => [b.model, "reasoning_effort" in b])).toEqual([
      ["gemini-2.0-flash", true],
      ["gemini-2.0-flash", false],
      ["gemini-2.0-flash", false],
      ["gemini-2.5-flash", true],
    ]);
    expect([...GeminiProvider.reasoningUnsupported]).toEqual(["gemini-2.0-flash"]);
  });

  it("the stream open gets the same retry", async () => {
    const reject = (b: Record<string, unknown>): Reply | null =>
      "reasoning_effort" in b ? { status: 400 } : null;
    const { bodies, fetch } = recorder(reject);
    const p = new GeminiProvider({ apiKey: "k", maxRetries: 0, fetch });
    await drain(
      p.astream(
        [{ role: "user", content: "q" }],
        new LLMConfig({ model: "gemini/g", reasoningEffort: "low" }),
      ),
    );
    expect(bodies.map((b) => "reasoning_effort" in b)).toEqual([true, false]);
  });

  it("no retry for a 400 without reasoning_effort, or for other errors", async () => {
    for (const [status, effortSet] of [
      [400, false],
      [500, true],
    ] as const) {
      const { bodies, fetch } = recorder(() => ({ status }));
      const p = new GeminiProvider({ apiKey: "k", maxRetries: 0, fetch });
      await expect(
        p.acomplete(
          [{ role: "user", content: "q" }],
          new LLMConfig({ model: "gemini/g", reasoningEffort: effortSet ? "low" : null }),
        ),
      ).rejects.toThrow();
      expect(bodies).toHaveLength(1);
    }
  });
});
