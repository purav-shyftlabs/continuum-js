// TS-only: content parts are new in TS; validateContentParts accepts every valid part and rejects
// every malformed one with InvalidContentPartError, on generated parts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { validateContentParts } from "../../src/index.js";
import "../../src/tokenizer.js";
import {
  b64,
  expectInvalid,
  imageType,
  mediaPart,
  nonBlank,
  validList,
} from "./content-parts-arbs.js";

describe("validateContentParts accepts", () => {
  it("every generated valid list, on a user message", () => {
    fc.assert(
      fc.property(validList, (parts) => {
        expect(() => validateContentParts(parts)).not.toThrow();
      }),
    );
  });

  it("a non-blank text-only list on any role", () => {
    fc.assert(
      fc.property(
        fc.array(nonBlank, { minLength: 1, maxLength: 3 }),
        fc.constantFrom("user", "assistant", "system", "tool"),
        (texts, role) => {
          const parts = texts.map((t) => ({ type: "text", text: t }));
          expect(() => validateContentParts(parts, role)).not.toThrow();
        },
      ),
    );
  });
});

describe("validateContentParts rejects", () => {
  it("non-lists, empty lists and all-blank lists", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.object()), (v) => {
        expectInvalid(() => validateContentParts(v), /must be a string or a list/);
      }),
    );
    expectInvalid(() => validateContentParts([]), /must not be empty/);
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[ \t\n]*$/), { minLength: 1, maxLength: 3 }),
        (ws) => {
          expectInvalid(
            () => validateContentParts(ws.map((t) => ({ type: "text", text: t }))),
            /every part is blank/,
          );
        },
      ),
    );
  });

  it("null, undefined and non-object entries, naming their index", () => {
    fc.assert(
      fc.property(
        validList,
        fc.constantFrom(null, undefined, 1, "x", true, [1]),
        fc.nat(),
        (parts, bad, at) => {
          const i = at % (parts.length + 1);
          const list: unknown[] = [...parts];
          list.splice(i, 0, bad);
          const got = bad === null ? "null" : typeof bad;
          expectInvalid(
            () => validateContentParts(list),
            new RegExp(`content\\[${i}\\]: must be an object, got ${got}`),
          );
        },
      ),
    );
  });

  it("unknown or missing part types (provider-native shapes included)", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom("image_url", "input_audio", "document", "video", "TEXT"),
          fc.string({ maxLength: 8 }).filter((s) => !["text", "image", "file"].includes(s)),
        ),
        (type) => {
          expectInvalid(
            () => validateContentParts([{ type, url: "https://x.test/a.png" }]),
            /content\[0\]\.type: '.*' is not a content part type/,
          );
        },
      ),
    );
    expectInvalid(() => validateContentParts([{ text: "hi" }]), /type: missing is not/);
    expectInvalid(() => validateContentParts([{ type: 7 }]), /type: missing is not/);
  });

  it("a text part without string text", () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer(), fc.constant(null), fc.constant(undefined)), (t) => {
        expectInvalid(() => validateContentParts([{ type: "text", text: t }]), /\.text: must be/);
      }),
    );
  });

  it("media on any role but user, with the role named", () => {
    fc.assert(
      fc.property(
        mediaPart,
        fc.constantFrom("assistant", "system", "tool", "function", "x"),
        (p, role) => {
          expectInvalid(
            () => validateContentParts([p], role),
            new RegExp(`only allowed in user messages, not '${role}'`),
          );
        },
      ),
    );
  });

  it("an image with both or neither of url and data", () => {
    fc.assert(
      fc.property(fc.webUrl(), b64, imageType, (url, data, mt) => {
        expectInvalid(
          () => validateContentParts([{ type: "image", url, data, media_type: mt }]),
          /exactly one of url or data/,
        );
      }),
    );
    expectInvalid(() => validateContentParts([{ type: "image" }]), /exactly one of url or data/);
  });

  it("URL schemes other than https, http and data, and relative or malformed URLs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("file", "javascript", "ftp", "blob", "vbscript", "chrome", "gopher"),
        fc.string({ maxLength: 10 }),
        (scheme, rest) => {
          expectInvalid(
            () => validateContentParts([{ type: "image", url: `${scheme}:${rest}` }]),
            new RegExp(`URL scheme '${scheme}:' is not allowed`),
          );
        },
      ),
    );
    for (const url of ["/etc/passwd", "a.png", " https://x.test/a.png", "https://", "http://"]) {
      expectInvalid(() => validateContentParts([{ type: "image", url }]), /relative or malformed/);
    }
    expectInvalid(
      () => validateContentParts([{ type: "image", url: 5 }]),
      /\.url: must be a string/,
    );
  });

  it("malformed data URLs and bad base64 in a URL", () => {
    for (const url of ["data:image/png,abc", "data:;base64,AAAA", "DATA:image/png;base64,AAAA"]) {
      expectInvalid(() => validateContentParts([{ type: "image", url }]), /malformed data URL/);
    }
    expectInvalid(
      () => validateContentParts([{ type: "image", url: "data:image/png;base64,A A=" }]),
      /not valid base64/,
    );
    expectInvalid(
      () => validateContentParts([{ type: "image", url: "data:image/svg+xml;base64,AAAA" }]),
      /media type 'image\/svg\+xml' is not allowed/,
    );
  });

  it("bad base64 data: empty, unpadded, whitespace, URL-safe alphabet", () => {
    fc.assert(
      fc.property(b64, imageType, (data, mt) => {
        for (const bad of [`${data}A`, `${data.slice(0, 2)}\n${data.slice(2)}`, `${data}-_==`]) {
          expectInvalid(
            () => validateContentParts([{ type: "image", data: bad, media_type: mt }]),
            /not valid base64/,
          );
        }
      }),
    );
    expectInvalid(
      () => validateContentParts([{ type: "image", data: "", media_type: "image/png" }]),
      /base64 data is empty/,
    );
    expectInvalid(
      () =>
        validateContentParts([
          { type: "image", data: "data:image/png;base64,", media_type: "image/png" },
        ]),
      /base64 data is empty/,
    );
  });

  it("media types not allowed for the part kind, or missing", () => {
    fc.assert(
      fc.property(
        b64,
        fc.constantFrom("application/pdf", "image/svg+xml", "text/html", "IMAGE/PNG", ""),
        (data, mt) => {
          expectInvalid(
            () => validateContentParts([{ type: "image", data, media_type: mt }]),
            /media type .* is not allowed \(allowed: image\/png/,
          );
        },
      ),
    );
    fc.assert(
      fc.property(
        b64,
        fc.constantFrom("image/png", "text/plain", "application/zip"),
        (data, mt) => {
          expectInvalid(
            () => validateContentParts([{ type: "file", data, media_type: mt }]),
            /media type .* is not allowed \(allowed: application\/pdf\)/,
          );
        },
      ),
    );
    expectInvalid(
      () => validateContentParts([{ type: "image", data: "AAAA" }]),
      /media type missing is not allowed/,
    );
    expectInvalid(
      () => validateContentParts([{ type: "image", data: "AAAA", media_type: 3 }]),
      /\.media_type: must be a string/,
    );
    expectInvalid(
      () =>
        validateContentParts([{ type: "image", url: "https://x.test/a", media_type: "text/html" }]),
      /media type 'text\/html' is not allowed/,
    );
    expectInvalid(
      () => validateContentParts([{ type: "file", data: "data:image/png;base64,AAAA" }]),
      /media type 'image\/png' is not allowed/,
    );
  });

  it("a data-URL data whose type differs from media_type, and malformed data-URL data", () => {
    fc.assert(
      fc.property(b64, (data) => {
        expectInvalid(
          () =>
            validateContentParts([
              { type: "image", data: `data:image/png;base64,${data}`, media_type: "image/jpeg" },
            ]),
          /does not match the data URL's type 'image\/png'/,
        );
      }),
    );
    expectInvalid(
      () => validateContentParts([{ type: "file", data: "data:application/pdf,xyz" }]),
      /\.data: malformed data URL/,
    );
  });

  it("missing file data, non-string data, and a bad image detail", () => {
    expectInvalid(
      () => validateContentParts([{ type: "file", media_type: "application/pdf" }]),
      /\.data: must be a base64 string/,
    );
    expectInvalid(
      () => validateContentParts([{ type: "image", data: 1, media_type: "image/png" }]),
      /\.data: must be a base64 string/,
    );
    expectInvalid(
      () => validateContentParts([{ type: "image", url: "https://x.test/a", detail: "max" }]),
      /\.detail: must be 'auto', 'low' or 'high'/,
    );
  });

  it("never quotes base64 in an error message", () => {
    fc.assert(
      fc.property(fc.base64String({ minLength: 40, maxLength: 80 }), (data) => {
        for (const bad of [
          { type: "image", data, media_type: "image/bmp" },
          { type: "image", data: `${data}!`, media_type: "image/png" },
          { type: "file", data: `data:image/png;base64,${data}` },
        ]) {
          try {
            validateContentParts([bad]);
          } catch (e) {
            expect((e as Error).message).not.toContain(data.slice(0, 40));
          }
        }
      }),
    );
  });
});
