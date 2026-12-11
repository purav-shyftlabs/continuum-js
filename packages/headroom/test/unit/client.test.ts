// Ported from tests/unit/llm/test_headroom_client.py @ continuum 2.1.0 (fa2f7de)
import { mockFetch } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CompressionStats, HeadroomClient, HeadroomHTTPError } from "../../src/index.js";

const RUNS = { numRuns: 25 };
const BASE = "http://127.0.0.1:8787";
const hash = fc.stringMatching(/^[0-9a-f]{24}$/);
const message = fc.record(
  {
    role: fc.constantFrom("user", "assistant", "tool", "system"),
    content: fc.string(),
    tool_call_id: fc.string({ minLength: 1, maxLength: 8 }),
  },
  { requiredKeys: ["role", "content"] },
);
const messages = fc.array(message, { minLength: 1, maxLength: 5 });
const compressResponse = fc.record({
  messages,
  tokens_before: fc.nat(),
  tokens_after: fc.nat(),
  tokens_saved: fc.nat(),
  compression_ratio: fc.double({ min: 0, max: 1, noNaN: true }),
  transforms_applied: fc.array(fc.string(), { maxLength: 3 }),
  ccr_hashes: fc.array(hash, { maxLength: 3 }),
});
const model = fc.constantFrom("gpt-4o", "claude-3-5-sonnet", "gemini/gemini-2.0-flash");

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

function clientWith(
  handler: (req: Request) => Response | Promise<Response>,
  apiKey: string | null = null,
): HeadroomClient {
  return new HeadroomClient({ apiBase: BASE, apiKey, fetch: mockFetch(handler) });
}

describe("TestCompress", () => {
  it("test_returns_compressed_messages_stats_and_hashes", async () => {
    await fc.assert(
      fc.asyncProperty(messages, model, compressResponse, async (msgs, m, resp) => {
        const client = clientWith(async (req) => {
          expect(new URL(req.url).pathname).toBe("/v1/compress");
          expect(req.method).toBe("POST");
          const body = (await req.json()) as Record<string, unknown>;
          expect(body.messages).toEqual(msgs);
          expect(body.model).toBe(m);
          return json(resp);
        });
        const [out, stats, hashes] = await client.compress(msgs, m);
        expect(out).toEqual(resp.messages);
        expect(stats).toBeInstanceOf(CompressionStats);
        expect(stats).toEqual(
          new CompressionStats(
            resp.tokens_before,
            resp.tokens_after,
            resp.tokens_saved,
            resp.compression_ratio,
            resp.transforms_applied,
          ),
        );
        expect(hashes).toEqual(resp.ccr_hashes);
      }),
      RUNS,
    );
  });

  it("test_ccr_hashes_defaults_to_empty_list", async () => {
    await fc.assert(
      fc.asyncProperty(compressResponse, async (resp) => {
        const client = clientWith(() => json({ ...resp, ccr_hashes: [] }));
        const [, , hashes] = await client.compress(resp.messages, "gpt-4o");
        expect(hashes).toEqual([]);
      }),
      RUNS,
    );
  });

  it("test_missing_ccr_hashes_field_tolerated", async () => {
    await fc.assert(
      fc.asyncProperty(messages, compressResponse, async (msgs, { ccr_hashes: _, ...resp }) => {
        const client = clientWith(() => json(resp));
        const [, , hashes] = await client.compress(msgs, "gpt-4o");
        expect(hashes).toEqual([]);
      }),
      RUNS,
    );
  });

  it("test_model_omitted_from_payload_when_none", async () => {
    await fc.assert(
      fc.asyncProperty(messages, fc.constantFrom(null, undefined, ""), async (msgs, m) => {
        let captured: Record<string, unknown> = {};
        const client = clientWith(async (req) => {
          captured = (await req.json()) as Record<string, unknown>;
          return json({});
        });
        // An empty body keeps Python's defaults: input messages, zero tokens, ratio 1.0.
        const [out, stats, hashes] = await client.compress(msgs, m);
        expect("model" in captured).toBe(false);
        expect(out).toBe(msgs);
        expect(stats).toEqual(new CompressionStats(0, 0, 0, 1.0, []));
        expect(hashes).toEqual([]);
      }),
      RUNS,
    );
  });

  it("test_http_error_raises_for_caller_policy", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 300, max: 599 }), async (status) => {
        const client = clientWith(() => new Response(null, { status }));
        const err = await client.compress([], "gpt-4o").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HeadroomHTTPError);
        expect(err).toMatchObject({
          name: "HeadroomHTTPError",
          status,
          url: `${BASE}/v1/compress`,
        });
      }),
      RUNS,
    );
  });

  it("test_connect_error_raises", async () => {
    const down = new TypeError("fetch failed");
    const client = clientWith(() => {
      throw down;
    });
    await expect(client.compress([], "gpt-4o")).rejects.toBe(down);
  });

  it("test_api_key_sent_as_bearer", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/), async (key) => {
        let auth: string | null = null;
        let type: string | null = null;
        const client = clientWith((req) => {
          auth = req.headers.get("authorization");
          type = req.headers.get("content-type");
          return json({});
        }, key);
        await client.compress([], "gpt-4o");
        expect(auth).toBe(`Bearer ${key}`);
        expect(type).toBe("application/json");
      }),
      RUNS,
    );
  });
});

describe("TestRetrieve", () => {
  it("test_returns_original_content", async () => {
    await fc.assert(
      fc.asyncProperty(
        hash,
        fc.string({ minLength: 1 }),
        fc.string(),
        async (h, query, original) => {
          const client = clientWith((req) => {
            const url = new URL(req.url);
            expect(url.pathname).toBe(`/v1/retrieve/${h}`);
            expect(url.searchParams.get("query")).toBe(query);
            return json({ original_content: original, content: "other" });
          });
          // An empty original_content falls through to `content` (Python's `or`).
          expect(await client.retrieve(h, query)).toBe(original || "other");
        },
      ),
      RUNS,
    );
  });

  it("test_falls_back_to_content_field", async () => {
    await fc.assert(
      fc.asyncProperty(hash, fc.string(), async (h, body) => {
        const client = clientWith(() => json({ content: body }));
        expect(await client.retrieve(h)).toBe(body);
      }),
      RUNS,
    );
  });

  it("test_query_omitted_when_none", async () => {
    await fc.assert(
      fc.asyncProperty(hash, fc.constantFrom(null, undefined, ""), async (h, query) => {
        let search = "unset";
        let auth: string | null = "unset";
        const client = clientWith((req) => {
          search = new URL(req.url).search;
          auth = req.headers.get("authorization");
          return json({ original_content: "x" });
        }, "k");
        await client.retrieve(h, query);
        expect(search).toBe("");
        expect(auth).toBe("Bearer k");
      }),
      RUNS,
    );
  });

  it("test_http_error_raises", async () => {
    const client = clientWith(() => new Response(null, { status: 404 }));
    await expect(client.retrieve("f".repeat(24))).rejects.toBeInstanceOf(HeadroomHTTPError);
  });
});

describe("TestHealthAndLifecycle", () => {
  it("test_health_check_true_when_healthy", async () => {
    let headers: Headers | undefined;
    const client = clientWith((req) => {
      headers = req.headers;
      expect(new URL(req.url).pathname).toBe("/health");
      return json({ status: "healthy" });
    }, "secret");
    expect(await client.healthCheck()).toBe(true);
    // /health is called without auth headers.
    expect(headers?.get("authorization")).toBeNull();
  });

  it("test_health_check_false_when_unreachable", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.integer({ min: 201, max: 599 }), async (down, status) => {
        const client = clientWith(() => {
          if (down) throw new TypeError("fetch failed");
          return new Response(null, { status });
        });
        expect(await client.healthCheck()).toBe(false);
      }),
      RUNS,
    );
  });

  it("test_aclose_closes_transport", async () => {
    const client = clientWith(() => json({}));
    await client.aclose();
    await expect(client.compress([], null)).rejects.toThrow("client has been closed");
  });

  it("test_api_base_trailing_slash_stripped", () => {
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: false, withFragments: false }), (url) => {
        const base = url.replace(/\/+$/, "");
        expect(new HeadroomClient({ apiBase: `${base}/` })._base).toBe(base);
        expect(new HeadroomClient({ apiBase: base })._base).toBe(base);
      }),
      RUNS,
    );
  });
});
