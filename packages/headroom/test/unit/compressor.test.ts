// Ported from tests/unit/llm/test_headroom_compressor.py @ continuum 2.1.0 (fa2f7de)
import { getLogger } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CompressionStats,
  type HeadroomBackend,
  HeadroomCompressor,
  HeadroomHTTPError,
  type HeadroomMessage,
} from "../../src/index.js";

const RUNS = { numRuns: 25 };

// The role-effect INFO log builds a tokenizer (seconds on a cold start); role-effect.test.ts covers it.
const compressorLog = getLogger("continuum.llm.headroom.compressor");
let savedLevel = compressorLog.level;
beforeAll(() => {
  savedLevel = compressorLog.level;
  compressorLog.setLevel("WARNING");
});
afterAll(() => {
  compressorLog.level = savedLevel;
});
const hash = fc.stringMatching(/^[0-9a-f]{24}$/);
// Content that can never contain a marker (no "=").
const plain = fc.string().map((s) => s.replaceAll("=", ""));
const message = fc.record({
  role: fc.constantFrom("user", "assistant", "tool", "system"),
  content: fc.oneof(plain, fc.constant(null)),
});
const messages = fc.array(message, { minLength: 1, maxLength: 5 });
const stats = fc
  .tuple(fc.nat(10_000), fc.nat(10_000), fc.array(fc.string(), { maxLength: 2 }))
  .map(
    ([before, after, t]) =>
      new CompressionStats(
        before,
        after,
        Math.max(0, before - after),
        before ? after / before : 1,
        t,
      ),
  );

function fakeBackend(
  result?: [HeadroomMessage[], CompressionStats, string[]],
  error?: unknown,
): HeadroomBackend & { compress: ReturnType<typeof vi.fn> } {
  return {
    compress: vi.fn(async () => {
      if (error !== undefined) throw error;
      return result as [HeadroomMessage[], CompressionStats, string[]];
    }),
    retrieve: vi.fn(async () => ""),
    aclose: vi.fn(async () => {}),
  };
}

describe("TestApply", () => {
  it("test_returns_compressed_messages", async () => {
    await fc.assert(
      fc.asyncProperty(messages, messages, stats, async (original, compressed, s) => {
        const c = new HeadroomCompressor(fakeBackend([compressed, s, []]), true);
        expect(await c.apply(original, "gpt-4o")).toEqual(compressed);
        expect(c.lastMessagesBefore).toBe(original);
        expect(c.lastMessagesAfter).toEqual(compressed);
      }),
      RUNS,
    );
  });

  it("test_returns_new_list_not_input_mutation", async () => {
    await fc.assert(
      fc.asyncProperty(messages, messages, stats, async (original, compressed, s) => {
        const snapshot = structuredClone(original);
        const c = new HeadroomCompressor(fakeBackend([compressed, s, []]), true);
        const result = await c.apply(original, "gpt-4o");
        expect(result).not.toBe(original);
        expect(original).toEqual(snapshot);
      }),
      RUNS,
    );
  });

  it("test_records_issued_hashes_from_ccr_hashes_field", async () => {
    await fc.assert(
      fc.asyncProperty(messages, stats, fc.array(hash, { maxLength: 4 }), async (msgs, s, hs) => {
        const c = new HeadroomCompressor(fakeBackend([msgs, s, hs]), true);
        await c.apply(msgs, "gpt-4o");
        expect(c.issuedHashes).toEqual(new Set(hs));
      }),
      RUNS,
    );
  });

  it("test_issued_hashes_accumulate_across_turns", async () => {
    await fc.assert(
      fc.asyncProperty(
        messages,
        stats,
        fc.array(fc.array(hash, { maxLength: 3 }), { minLength: 1, maxLength: 4 }),
        async (msgs, s, turns) => {
          const backend = fakeBackend();
          const c = new HeadroomCompressor(backend, true);
          for (const hs of turns) {
            backend.compress.mockResolvedValueOnce([msgs, s, hs]);
            await c.apply(msgs, "gpt-4o");
          }
          expect(c.issuedHashes).toEqual(new Set(turns.flat()));
          // run totals sum every apply() call
          expect(c.runTotals).toEqual({
            calls: turns.length,
            tokens_before: s.tokensBefore * turns.length,
            tokens_after: s.tokensAfter * turns.length,
            tokens_removed: (s.tokensBefore - s.tokensAfter) * turns.length,
          });
          c.resetRunCounters();
          expect(c.runTotals).toEqual({
            calls: 0,
            tokens_before: 0,
            tokens_after: 0,
            tokens_removed: 0,
          });
        },
      ),
      RUNS,
    );
  });

  it("test_last_stats_exposed_for_observability", async () => {
    await fc.assert(
      fc.asyncProperty(messages, stats, async (msgs, s) => {
        const c = new HeadroomCompressor(fakeBackend([msgs, s, []]), true);
        await c.apply(msgs, "gpt-4o");
        expect(c.lastStats).toBe(s);
      }),
      RUNS,
    );
  });
});

const failures = fc.constantFrom<unknown>(
  new TypeError("fetch failed"),
  new HeadroomHTTPError(502, "http://x/v1/compress"),
  new Error("boom"),
);

describe("TestFailurePolicy", () => {
  it("test_fail_open_returns_original_messages", async () => {
    await fc.assert(
      fc.asyncProperty(messages, failures, async (msgs, err) => {
        const c = new HeadroomCompressor(fakeBackend(undefined, err), true);
        expect(await c.apply(msgs, "gpt-4o")).toBe(msgs);
      }),
      RUNS,
    );
  });

  it("test_fail_closed_reraises", async () => {
    await fc.assert(
      fc.asyncProperty(messages, failures, async (msgs, err) => {
        const c = new HeadroomCompressor(fakeBackend(undefined, err), false);
        await expect(c.apply(msgs, "gpt-4o")).rejects.toBe(err);
      }),
      RUNS,
    );
  });

  it("test_fail_open_covers_http_status_errors", async () => {
    await fc.assert(
      fc.asyncProperty(messages, fc.integer({ min: 400, max: 599 }), async (msgs, status) => {
        const err = new HeadroomHTTPError(status, "http://x/v1/compress");
        const c = new HeadroomCompressor(fakeBackend(undefined, err), true);
        expect(await c.apply(msgs, "gpt-4o")).toBe(msgs);
      }),
      RUNS,
    );
  });

  it("test_failure_does_not_record_hashes_or_stats", async () => {
    await fc.assert(
      fc.asyncProperty(messages, failures, async (msgs, err) => {
        const c = new HeadroomCompressor(fakeBackend(undefined, err), true);
        await c.apply(msgs, "gpt-4o");
        expect(c.issuedHashes).toEqual(new Set());
        expect(c.lastStats).toBeNull();
        expect(c.runTotals.calls).toBe(0);
      }),
      RUNS,
    );
  });
});

const marker = (h: string, lines: number): string =>
  `[${lines} lines compressed to 7. Retrieve more: hash=${h}]`;

describe("TestHashSourceUnion", () => {
  it("test_marker_hash_recorded_when_field_empty", async () => {
    await fc.assert(
      fc.asyncProperty(messages, plain, hash, fc.nat(), async (msgs, prefix, h, n) => {
        const marked = [
          ...msgs,
          { role: "tool", tool_call_id: "c1", content: prefix + marker(h, n) },
        ];
        const c = new HeadroomCompressor(
          fakeBackend([marked, new CompressionStats(1, 1, 0, 1, []), []]),
        );
        await c.apply(msgs, "gpt-4o");
        expect(c.issuedHashes).toEqual(new Set([h]));
      }),
      RUNS,
    );
  });

  it("test_union_of_field_and_markers", async () => {
    await fc.assert(
      fc.asyncProperty(
        messages,
        fc.array(hash, { maxLength: 3 }),
        fc.array(hash, { maxLength: 3 }),
        async (msgs, field, markers) => {
          const marked = [
            ...msgs,
            ...markers.map((h, i) => ({ role: "tool", content: `x\n${marker(h, i)}` })),
          ];
          const c = new HeadroomCompressor(
            fakeBackend([marked, new CompressionStats(1, 1, 0, 1, []), field]),
          );
          await c.apply(msgs, "gpt-4o");
          expect(c.issuedHashes).toEqual(new Set([...field, ...markers]));
        },
      ),
      RUNS,
    );
  });

  it("test_no_false_positives_on_plain_content", async () => {
    await fc.assert(
      fc.asyncProperty(messages, stats, async (msgs, s) => {
        const c = new HeadroomCompressor(fakeBackend([msgs, s, []]));
        await c.apply(msgs, "gpt-4o");
        expect(c.issuedHashes).toEqual(new Set());
      }),
      RUNS,
    );
  });

  it("test_marker_scan_handles_non_string_content", async () => {
    await fc.assert(
      fc.asyncProperty(hash, plain, async (h, text) => {
        const weird = [
          { role: "assistant", content: null },
          { role: "user", content: [{ type: "text", text: `${text} ${marker(h, 1)}` }] },
          { role: "user", content: { nested: { deeper: [marker(h, 2)] } } },
          { role: "user", content: 42 },
        ];
        const c = new HeadroomCompressor(
          fakeBackend([weird, new CompressionStats(1, 1, 0, 1, []), []]),
        );
        await c.apply([], "gpt-4o");
        expect(c.issuedHashes).toEqual(new Set([h]));
      }),
      RUNS,
    );
  });
});
