// TS-only: redactMedia keeps base64 media out of logs and telemetry. Content parts and provider
// media blocks become placeholders, data URLs and long base64 runs in strings are replaced, and
// nothing else changes (same reference when there was nothing to replace).
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  LEVELS,
  LogRecord,
  logContent,
  mediaPlaceholder,
  PromptContentFilter,
  redactMedia,
  redactMediaString,
} from "../../../src/index.js";
import { overrideSettings } from "../settings/override.js";

// Binary-looking base64 (mixed case and digits), long enough to trip the run heuristic.
const blob = fc
  .base64String({ minLength: 300, maxLength: 600 })
  .filter((s) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s));
const small = fc.base64String({ minLength: 4, maxLength: 40 });
const mt = fc.constantFrom("image/png", "image/jpeg", "application/pdf", "audio/wav");

describe("mediaPlaceholder", () => {
  it("labels the decoded size in bytes below 1KB and KB above, padding excluded", () => {
    expect(mediaPlaceholder("image", "image/png", "AAAA")).toBe("[image image/png 3B]");
    expect(mediaPlaceholder("image", "image/png", "AA==")).toBe("[image image/png 1B]");
    expect(mediaPlaceholder("image", "image/png", "AAA=")).toBe("[image image/png 2B]");
    expect(mediaPlaceholder("file", "", "A".repeat(4096))).toBe("[file 3KB]");
    expect(mediaPlaceholder("x", "t", "")).toBe("[x t 0B]");
  });
});

describe("redactMediaString", () => {
  it("replaces data URLs and binary-looking base64 runs, keeps the text around them", () => {
    fc.assert(
      fc.property(mt, small, blob, fc.stringMatching(/^[a-z ]{0,20}$/), (m, d, b, t) => {
        const out = redactMediaString(`${t} data:${m};base64,${d} ${t} ${b} ${t}`);
        expect(out).toContain(`[data ${m} `);
        expect(out).toMatch(/\[base64 \d+(B|KB)\]/);
        expect(out).not.toContain(b);
        expect(out.startsWith(t)).toBe(true);
      }),
    );
  });

  it("leaves prose, ids, hex and single-case runs alone", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (s) => {
        fc.pre(!s.includes(";base64,"));
        expect(redactMediaString(s)).toBe(s);
      }),
    );
    for (const s of [
      "x".repeat(600),
      "ab12".repeat(100),
      "ABCD".repeat(100),
      "deadbeef".repeat(40),
    ]) {
      expect(redactMediaString(s)).toBe(s);
    }
  });
});

describe("redactMedia", () => {
  it("replaces our parts and every provider media shape with a placeholder", () => {
    fc.assert(
      fc.property(small, mt, (d, m) => {
        const cases: [unknown, string][] = [
          [{ type: "image", data: d, media_type: m }, `[image ${m} `],
          [{ type: "image", url: `data:${m};base64,${d}` }, `[image ${m} `],
          [{ type: "file", data: `data:${m};base64,${d}`, media_type: m }, `[file ${m} `],
          [{ type: "image_url", image_url: { url: `data:${m};base64,${d}` } }, `[image ${m} `],
          [{ type: "image_url", image_url: `data:${m};base64,${d}` }, `[image ${m} `],
          [{ type: "file", file: { file_data: `data:${m};base64,${d}` } }, `[file ${m} `],
          [{ type: "image", source: { type: "base64", media_type: m, data: d } }, `[image ${m} `],
          [{ type: "document", source: { type: "base64", media_type: m, data: d } }, `[file ${m} `],
          [{ type: "input_audio", input_audio: { data: d, format: "wav" } }, "[input_audio wav "],
          [{ type: "image", data: d }, "[image "],
        ];
        for (const [block, prefix] of cases) {
          const out = redactMedia([{ role: "user", content: [block] }]) as { content: unknown[] }[];
          const shown = out[0]?.content[0] as string;
          expect(shown.startsWith(prefix)).toBe(true);
          expect(shown).not.toContain(d.length > 8 ? d : "\u0000");
        }
      }),
    );
  });

  it("shows an http(s) image URL as is and leaves media-typed blocks without media alone", () => {
    fc.assert(
      fc.property(fc.webUrl(), (url) => {
        expect(redactMedia({ type: "image", url })).toBe(`[image ${url}]`);
        expect(redactMedia({ type: "image", source: { type: "url", url } })).toBe(`[image ${url}]`);
      }),
    );
    const schema = { type: "file", description: "an upload" };
    expect(redactMedia(schema)).toBe(schema);
  });

  it("returns the same reference when nothing changes, a copy otherwise (input untouched)", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const json = JSON.stringify(v);
        if (
          /"type":"(image|file|image_url|document|input_audio)"|;base64,|[A-Za-z0-9+/]{256}/.test(
            json,
          )
        ) {
          return;
        }
        expect(redactMedia(v)).toBe(v);
      }),
    );
    fc.assert(
      fc.property(small, (d) => {
        const msg = {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            { type: "image", data: d, media_type: "image/png" },
          ],
        };
        const before = structuredClone(msg);
        const out = redactMedia(msg);
        expect(out).not.toBe(msg);
        expect(out.content[0]).toBe(msg.content[0]);
        expect(msg).toEqual(before);
      }),
    );
  });

  it("survives cycles, and passes non-plain values through", () => {
    const a: Record<string, unknown> = { type: "x" };
    a.self = a;
    a.list = [a];
    expect(redactMedia(a)).toBe(a);
    const date = new Date(0);
    expect(redactMedia(date)).toBe(date);
    expect(redactMedia(5)).toBe(5);
    expect(redactMedia(null)).toBe(null);
  });
});

describe("PromptContentFilter reveal", () => {
  afterEach(() => overrideSettings({ logPromptContent: false }));

  it("a revealed logContent() value shows media as placeholders, never base64", () => {
    overrideSettings({ logPromptContent: true });
    fc.assert(
      fc.property(blob, (b) => {
        const parts = [
          { type: "text", text: "look" },
          { type: "image", data: b, media_type: "image/png" },
        ];
        for (const arg of [parts, `prefix ${b}`]) {
          const record = new LogRecord({
            name: "p",
            level: LEVELS.INFO,
            msg: "%s",
            args: [logContent(arg)],
          });
          new PromptContentFilter().filter(record);
          expect(record.getMessage()).not.toContain(b);
        }
      }),
      { numRuns: 20 },
    );
  });
});
