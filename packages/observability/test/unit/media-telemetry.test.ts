// TS-only: base64 media in multimodal content never reaches telemetry. truncateData (every span
// input and output goes through it) and tracedOperation's str(args) show placeholders instead.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import * as tc from "../../src/trace-context.js";
import { truncateData } from "../../src/trace-context-data.js";

const blob = fc
  .base64String({ minLength: 300, maxLength: 3000 })
  .filter((s) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s));
const text = fc.stringMatching(/^[a-z ]{1,20}$/);

describe("truncateData with content parts", () => {
  it("keeps the text, replaces the media, under and over the size cap", () => {
    fc.assert(
      fc.property(text, blob, fc.constantFrom(64, 10 * 1024), (t, b, max) => {
        const data = {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: t },
                { type: "image", data: b, media_type: "image/png" },
              ],
            },
            {
              role: "user",
              content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${b}` } }],
            },
          ],
        };
        const out = JSON.stringify(truncateData(data, max));
        expect(out).not.toContain(b.slice(0, 64));
        if (max > 1000) {
          expect(out).toContain(t);
          expect(out).toContain("[image image/png ");
        }
      }),
      { numRuns: 30 },
    );
  });

  it("data without media is returned exactly as before", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), fc.string({ maxLength: 30 })),
        (d) => {
          expect(truncateData(d)).toEqual(d);
        },
      ),
    );
  });

  it("the unencodable fallback string is redacted too", () => {
    fc.assert(
      fc.property(blob, (b) => {
        const cyclic: Record<string, unknown> = { s: `data:image/png;base64,${b}` };
        cyclic.self = cyclic;
        expect(String(truncateData(cyclic))).not.toContain(b.slice(0, 64));
      }),
      { numRuns: 10 },
    );
  });
});

describe("tracedOperation str(args)", () => {
  it("shows media in arguments as placeholders", async () => {
    await fc.assert(
      fc.asyncProperty(blob, async (b) => {
        const parent = { span: vi.fn(() => ({ end: vi.fn() })) };
        await tc.forkTraceContext(async () => {
          tc.clearTraceContext();
          tc.setTraceContext({ trace_id: "t", trace_client: parent as never });
          const op = tc.tracedOperation("op")(async (_parts: unknown) => 1);
          await op([{ type: "image", data: b, media_type: "image/png" }]);
        });
        const calls = parent.span.mock.calls as unknown as [Record<string, unknown>][];
        const args = String((calls[0]?.[0].input as { args: string } | undefined)?.args);
        expect(args).toContain("[image image/png ");
        expect(args).not.toContain(b.slice(0, 64));
      }),
      { numRuns: 10 },
    );
  });

  it("captureInput false records no input", async () => {
    const parent = { span: vi.fn(() => ({ end: vi.fn() })) };
    await tc.forkTraceContext(async () => {
      tc.clearTraceContext();
      tc.setTraceContext({ trace_id: "t", trace_client: parent as never });
      await tc.tracedOperation("op", { captureInput: false })(async (_x: unknown) => 1)("x");
    });
    const calls = parent.span.mock.calls as unknown as [Record<string, unknown>][];
    expect(calls[0]?.[0].input).toBeNull();
  });
});
