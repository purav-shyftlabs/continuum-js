// TS-only: a content-part message holding media reaches long-term memory as its text only (no
// base64 in fact extraction or the embedder); string messages are cleaned exactly as before, and
// other list content (text blocks only) passes through as Python passes it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _stripHiddenFromMessages } from "../../src/client.js";

describe("_stripHiddenFromMessages with content parts", () => {
  it("reduces a part list with media to its text parts, hidden characters stripped", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z ]{0,20}$/), { maxLength: 4 }),
        fc.base64String({ minLength: 8, maxLength: 64 }),
        (texts, data) => {
          const content = [
            ...texts.map((text) => ({ type: "text", text: `${text}​` })),
            { type: "image", data, media_type: "image/png" },
          ];
          const msg = { role: "user", content };
          const [out] = _stripHiddenFromMessages([msg]);
          expect(out).toEqual({ role: "user", content: texts.join("\n") });
          expect(msg.content).toBe(content); // never mutated
        },
      ),
    );
  });

  it("a text-block list without media is left as is (same object)", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 3 }), (texts) => {
        const msg = { role: "user", content: texts.map((text) => ({ type: "text", text })) };
        expect(_stripHiddenFromMessages([msg])[0]).toBe(msg);
      }),
    );
  });

  it("string content is cleaned of hidden characters, nothing else changes", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z ]{0,20}$/), (s) => {
        const [out] = _stripHiddenFromMessages([{ role: "user", content: `${s}​` }]);
        expect(out).toEqual({ role: "user", content: s });
      }),
    );
  });
});
