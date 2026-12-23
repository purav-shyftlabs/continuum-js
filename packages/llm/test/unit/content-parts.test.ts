// TS-only: multimodal content parts (text / image / file): boundary validation, provider mappings,
// previews, token estimates, the summarisation rule, and that string content keeps its exact form.
import { pyStr } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ChatMessage,
  ContextWindowManager,
  contentPartSchema,
  contentPreview,
  contentText,
  FILE_TOKEN_ESTIMATE,
  hasContentParts,
  IMAGE_TOKEN_ESTIMATE,
  isMediaPart,
  mediaPartTokens,
  ProgressiveContextManager,
  parseDataUrl,
  toAnthropicContent,
  toOpenAIContent,
  toProviderContent,
} from "../../src/index.js";
import "../../src/tokenizer.js";
import {
  b64,
  expectInvalid,
  imageType,
  mediaPart,
  nonBlank,
  textPart,
  validList,
} from "./content-parts-arbs.js";

describe("contentPartSchema / ChatMessage", () => {
  it("string content parses and serialises exactly as before", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const msg = ChatMessage.parse({ role: "user", content: s });
        expect(msg.content).toBe(s);
        expect(ChatMessage.toDict(msg)).toEqual({ role: "user", content: s });
      }),
    );
  });

  it("a valid part list round-trips through JSON (the Redis session form) unchanged", () => {
    fc.assert(
      fc.property(validList, (parts) => {
        const msg = ChatMessage.parse({ role: "user", content: parts });
        const back = ChatMessage.parse(JSON.parse(JSON.stringify(ChatMessage.toDict(msg))));
        expect(back.content).toEqual(parts);
      }),
    );
  });

  it("rejects bad parts, empty lists and media on a non-user message", () => {
    expect(() => ChatMessage.parse({ role: "user", content: [{ type: "image" }] })).toThrow(
      /exactly one of url or data/,
    );
    expect(() => ChatMessage.parse({ role: "user", content: [] })).toThrow(/must not be empty/);
    fc.assert(
      fc.property(mediaPart, fc.constantFrom("assistant", "system", "tool"), (p, role) => {
        expect(() => ChatMessage.parse({ role, content: [p] })).toThrow(/only allowed in user/);
      }),
    );
    expect(contentPartSchema.safeParse({ type: "text", text: "x" }).success).toBe(true);
    expect(contentPartSchema.safeParse({ type: "nope" }).success).toBe(false);
  });
});

describe("contentText / contentPreview / hasContentParts / parseDataUrl", () => {
  it("contentText joins only the text parts; contentPreview adds a placeholder per media part", () => {
    fc.assert(
      fc.property(validList, (parts) => {
        const texts = parts.filter((p) => p.type === "text").map((p) => p.text);
        expect(contentText(parts)).toBe(texts.join("\n"));
        expect(hasContentParts(parts)).toBe(true);
        const preview = contentPreview(parts);
        for (const p of parts) {
          if (p.type === "image" && p.data) expect(preview).not.toContain(p.data);
          if (p.type === "file") expect(preview).toMatch(/\[file application\/pdf \d+B\]/);
        }
        expect(preview.split("\n").filter((l) => /^\[(image|file) /.test(l)).length).toBe(
          parts.filter((p) => p.type !== "text").length,
        );
      }),
    );
  });

  it("strings pass as is; non-lists are empty; junk entries contribute nothing", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        expect(contentText(s)).toBe(s);
        expect(contentPreview(s)).toBe(s);
      }),
    );
    expect(contentText(null)).toBe("");
    expect(contentText(5)).toBe("");
    expect(contentPreview(undefined)).toBe("");
    expect(contentPreview([null, { type: "text", text: 1 }, { type: "text", text: "a" }])).toBe(
      "a",
    );
    expect(hasContentParts([{ type: "text", text: "a" }])).toBe(false);
    expect(hasContentParts("x")).toBe(false);
  });

  it("parseDataUrl round-trips a base64 data URL and rejects anything else", () => {
    fc.assert(
      fc.property(imageType, b64, fc.webUrl(), (mt, data, url) => {
        expect(parseDataUrl(`data:${mt};base64,${data}`)).toEqual({ media_type: mt, data });
        expect(parseDataUrl(url)).toBeNull();
      }),
    );
  });

  it("isMediaPart / mediaPartTokens cover our and provider shapes", () => {
    for (const t of ["image", "image_url"]) {
      expect(isMediaPart({ type: t })).toBe(true);
      expect(mediaPartTokens({ type: t })).toBe(IMAGE_TOKEN_ESTIMATE);
    }
    for (const t of ["file", "document"]) {
      expect(isMediaPart({ type: t })).toBe(true);
      expect(mediaPartTokens({ type: t })).toBe(FILE_TOKEN_ESTIMATE);
    }
    expect(isMediaPart({ type: "text" })).toBe(false);
    expect(isMediaPart(null)).toBe(false);
    expect(mediaPartTokens(null)).toBe(IMAGE_TOKEN_ESTIMATE);
  });
});

const dataUrlOf = (p: { data?: string; media_type?: string }): string =>
  (p.data as string).startsWith("data:")
    ? (p.data as string)
    : `data:${p.media_type};base64,${p.data}`;

describe("toOpenAIContent", () => {
  it("maps images to image_url and files to file_data with a filename", () => {
    fc.assert(
      fc.property(validList, (parts) => {
        const out = toOpenAIContent(parts);
        expect(out).toHaveLength(parts.length);
        parts.forEach((p, i) => {
          if (p.type === "text") expect(out[i]).toEqual({ type: "text", text: p.text });
          else if (p.type === "image") {
            const image_url: Record<string, unknown> = { url: p.url ?? dataUrlOf(p) };
            if (p.detail) image_url.detail = p.detail;
            expect(out[i]).toEqual({ type: "image_url", image_url });
          } else {
            expect(out[i]).toEqual({
              type: "file",
              file: { file_data: dataUrlOf(p), filename: p.filename || "document.pdf" },
            });
          }
        });
      }),
    );
  });
});

describe("toAnthropicContent", () => {
  it("maps images to image blocks and files to document blocks; drops blank text", () => {
    fc.assert(
      fc.property(validList, (parts) => {
        const expected = parts.flatMap((p) => {
          if (p.type === "text") return p.text.trim() ? [{ type: "text", text: p.text }] : [];
          if (p.type === "image") {
            const parsed = parseDataUrl(p.url ?? (p.data as string));
            const source = parsed
              ? { type: "base64", ...parsed }
              : p.url !== undefined
                ? { type: "url", url: p.url }
                : { type: "base64", media_type: p.media_type, data: p.data };
            return [{ type: "image", source }];
          }
          const source = parseDataUrl(p.data) ?? { media_type: p.media_type, data: p.data };
          const block: Record<string, unknown> = {
            type: "document",
            source: { type: "base64", ...source },
          };
          if (p.filename) block.title = p.filename;
          return [block];
        });
        expect(toAnthropicContent(parts)).toEqual(expected);
      }),
    );
  });
});

describe("toProviderContent", () => {
  it("leaves strings, null and lists without media untouched (same reference)", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.constant(null),
          fc.array(textPart),
          fc.array(fc.record({ type: fc.constant("image_url"), image_url: fc.object() })),
        ),
        fc.constantFrom("openai" as const, "gemini" as const, "anthropic" as const),
        fc.constantFrom("user", "assistant", "system"),
        (content, provider, role) => {
          expect(toProviderContent(role, content, provider)).toBe(content);
        },
      ),
    );
  });

  it("validates and maps per provider", () => {
    fc.assert(
      fc.property(validList, (parts) => {
        expect(toProviderContent("user", parts, "openai")).toEqual(toOpenAIContent(parts));
        expect(toProviderContent("user", parts, "anthropic")).toEqual(toAnthropicContent(parts));
        expectInvalid(() => toProviderContent(undefined, parts, "openai"), /not 'undefined'/);
        expectInvalid(() => toProviderContent("assistant", parts, "anthropic"), /only allowed/);
      }),
    );
  });

  it("Gemini takes inline images, refuses file parts and remote image URLs", () => {
    fc.assert(
      fc.property(imageType, b64, fc.webUrl(), (mt, data, url) => {
        const inline = [
          { type: "image" as const, data, media_type: mt },
          { type: "image" as const, url: `data:${mt};base64,${data}` },
        ];
        expect(toProviderContent("user", inline, "gemini")).toEqual(toOpenAIContent(inline));
        expectInvalid(
          () => toProviderContent("user", [{ type: "image", url }], "gemini"),
          /content\[0\]\.url: Gemini takes images as base64/,
        );
        expectInvalid(
          () =>
            toProviderContent(
              "user",
              [...inline, { type: "file", data, media_type: "application/pdf" }],
              "gemini",
            ),
          /content\[2\]: Gemini does not take file parts/,
        );
      }),
    );
  });
});

describe("token counting with parts", () => {
  const cwm = new ContextWindowManager();
  it("counts text parts like text and media at a fixed estimate, whatever their size", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), fc.integer({ min: 0, max: 3 }), b64, (t, n, d) => {
        const images = Array.from({ length: n }, () => ({
          type: "image" as const,
          data: d.repeat(50),
          media_type: "image/png",
        }));
        const withParts = cwm.countTokens(
          [{ role: "user", content: [{ type: "text", text: t }, ...images] }],
          "gpt-4o",
        );
        const textOnly = cwm.countTokens(
          [{ role: "user", content: [{ type: "text", text: t }] }],
          "gpt-4o",
        );
        expect(withParts - textOnly).toBe(n * IMAGE_TOKEN_ESTIMATE);
      }),
    );
    // The character estimate (when tiktoken fails, here on a non-string role) uses the same rule.
    fc.assert(
      fc.property(nonBlank, fc.integer({ min: 1, max: 3 }), (t, n) => {
        const images = Array.from({ length: n }, () => ({
          type: "image",
          data: "AAAA".repeat(500),
        }));
        const est = (content: unknown[]) =>
          cwm.countTokens([{ role: 7 as never, content }], "gpt-4o");
        // Text parts by length, each media part at its token estimate x 4 chars, plus the role.
        expect(est([{ type: "text", text: t }, ...images])).toBe(
          Math.floor((t.length + n * IMAGE_TOKEN_ESTIMATE * 4 + 1) / 4),
        );
      }),
      { numRuns: 10 },
    );
    // Content without media keeps the old rules on both paths (a dict counts nothing on the
    // tiktoken path; on the estimate path strings count as is and anything else as its str()).
    const plain = cwm.countTokens([{ role: "user", content: { a: 1 } as never }], "gpt-4o");
    expect(plain).toBe(cwm.countTokens([{ role: "user", content: "" }], "gpt-4o"));
    const textList = [{ type: "text", text: "x" }];
    expect(
      cwm.countTokens(
        [
          { role: 7 as never, content: "abcd" },
          { role: 7 as never, content: null },
          { role: 7 as never, content: textList as never },
        ],
        "gpt-4o",
      ),
    ).toBe(Math.floor((4 + 1 + 0 + 1 + pyStr(textList).length + 1) / 4));
    const file = { type: "file", data: "AAAA", media_type: "application/pdf" };
    const empty = cwm.countTokens([{ role: "user", content: [] }], "gpt-4o");
    expect(cwm.countTokens([{ role: "user", content: [file] }], "gpt-4o") - empty).toBe(
      FILE_TOKEN_ESTIMATE,
    );
  });
});

describe("summarisation of older messages with media", () => {
  const pcm = new ProgressiveContextManager();
  it("the summarizer input and the text summary carry a placeholder per media part, no base64", () => {
    fc.assert(
      fc.property(nonBlank, fc.base64String({ minLength: 40, maxLength: 80 }), (t, data) => {
        const msgs = [
          {
            role: "user",
            content: [
              { type: "text", text: t },
              { type: "image", data, media_type: "image/png" },
            ],
          },
          { role: "user", content: [{ type: "text", text: t }] },
        ];
        const formatted = pcm.formatMessagesForSummary([
          ...msgs,
          { role: "assistant", content: null },
        ]);
        expect(formatted).toContain(`USER: ${t}\n[image image/png `);
        expect(formatted).not.toContain(data);
        const summary = String(pcm.textSummary(msgs)[0]?.content);
        expect(summary).toContain(`1. user: ${t}\n[image image/png`);
        expect(summary).not.toContain(data);
      }),
    );
  });
});
