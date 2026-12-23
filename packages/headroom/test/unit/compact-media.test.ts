// TS-only: the headroom debug preview shows media in content-part lists as placeholders, never
// the base64 (even the first DEBUG_CONTENT_PREVIEW characters of it).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _compactMessages } from "../../src/client.js";

describe("_compactMessages with content parts", () => {
  it("previews text and a placeholder, no base64", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z ]{1,20}$/),
        fc.base64String({ minLength: 40, maxLength: 400 }),
        (t, b) => {
          const out = _compactMessages([
            {
              role: "user",
              content: [
                { type: "text", text: t },
                { type: "image", data: b, media_type: "image/png" },
              ],
            },
          ]);
          expect(out).toContain(t);
          expect(out).toContain("[image image/png ");
          expect(out).not.toContain(b.slice(0, 40));
        },
      ),
    );
  });
});
