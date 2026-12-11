// TS-only: getModelLimitsAsync, the async Gemini model-info lookup that replaces Python's blocking
// urllib call inside get_model_limits (spec 03 section 4.5). The key travels in a header, never the URL.
import { settings } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContextWindowManager } from "../../src/context-window.js";

describe("getModelLimitsAsync", () => {
  let saved: string | null;
  beforeEach(() => {
    saved = settings.geminiApiKey;
    settings.geminiApiKey = "secret-key";
  });
  afterEach(() => {
    settings.geminiApiKey = saved;
  });

  it("uses the API limits for unknown Gemini models and caches them", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("gemini/", "google/", ""),
        fc
          .stringMatching(/^gemini-[a-z0-9.-]{1,10}$/)
          .filter((m) => !ContextWindowManager.DEFAULT_LIMITS.some(([k]) => m.includes(k))),
        fc.integer({ min: 1, max: 5_000_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        async (prefix, bare, input, output) => {
          const calls: [string, RequestInit | undefined][] = [];
          const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
            calls.push([url, init]);
            return Response.json({ inputTokenLimit: input, outputTokenLimit: String(output) });
          };
          const cwm = new ContextWindowManager({ fetch });
          const limits = await cwm.getModelLimitsAsync(prefix + bare);
          expect(limits.toDict()).toMatchObject({
            max_tokens: input,
            max_input_tokens: input,
            max_output_tokens: output,
            effective_input_limit: input,
          });
          expect(calls).toHaveLength(1);
          const [url, init] = calls[0] as [string, RequestInit];
          expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${bare}`);
          expect(url).not.toContain("secret-key");
          expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("secret-key");
          // Cached: the sync lookup now sees the API result, and no second request is made.
          expect(cwm.getModelLimits(prefix + bare)).toBe(limits);
          await cwm.getModelLimitsAsync(prefix + bare);
          expect(calls).toHaveLength(1);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("skips the API for table hits, non-Gemini models and a missing key", async () => {
    const fetch = async (): Promise<Response> => {
      throw new Error("must not be called");
    };
    const cwm = new ContextWindowManager({ fetch });
    expect((await cwm.getModelLimitsAsync("gemini-2.5-pro")).maxTokens).toBe(1000000);
    expect((await cwm.getModelLimitsAsync("gpt-4o")).maxTokens).toBe(128000);
    settings.geminiApiKey = null;
    expect((await cwm.getModelLimitsAsync("gemini-x")).maxTokens).toBe(1000000);
    expect((await cwm.getModelLimitsAsync("google/palm")).maxTokens).toBe(4096);
  });

  it("falls back to the family default when the API fails or omits a limit", async () => {
    const bodies = [
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.resolve(new Response("not json")),
      () => Promise.resolve(Response.json({ inputTokenLimit: 5 })),
      () =>
        Promise.resolve(
          Response.json({ inputTokenLimit: 5, outputTokenLimit: 1 }, { status: 404 }),
        ),
    ];
    for (const body of bodies) {
      const cwm = new ContextWindowManager({ fetch: body });
      expect((await cwm.getModelLimitsAsync("gemini-x")).maxTokens).toBe(1000000);
    }
  });
});
