// Shared fast-check generators and assertions for the content-part tests.
import fc from "fast-check";
import { expect } from "vitest";
import {
  type ContentPart,
  type FileContentPart,
  type ImageContentPart,
  InvalidContentPartError,
  LLMInvalidRequestError,
  type TextContentPart,
} from "../../src/index.js";

export const b64: fc.Arbitrary<string> = fc.base64String({ minLength: 4, maxLength: 64 });
export const imageType: fc.Arbitrary<string> = fc.constantFrom(
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
);
export const text: fc.Arbitrary<string> = fc.string({ maxLength: 20 });
export const nonBlank: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z ]{0,15}$/);
export const textPart: fc.Arbitrary<TextContentPart> = fc.record({
  type: fc.constant("text" as const),
  text,
});
export const imagePart: fc.Arbitrary<ImageContentPart> = fc.oneof(
  fc.record(
    {
      type: fc.constant("image" as const),
      url: fc.webUrl(),
      detail: fc.constantFrom("auto" as const, "low" as const, "high" as const),
    },
    { requiredKeys: ["type", "url"] },
  ),
  fc.record({ type: fc.constant("image" as const), data: b64, media_type: imageType }),
  fc
    .tuple(imageType, b64)
    .map(([mt, d]) => ({ type: "image" as const, url: `data:${mt};base64,${d}` })),
  fc
    .tuple(imageType, b64)
    .map(([mt, d]) => ({ type: "image" as const, data: `data:${mt};base64,${d}` })),
);
export const filePart: fc.Arbitrary<FileContentPart> = fc.record(
  {
    type: fc.constant("file" as const),
    data: b64,
    media_type: fc.constant("application/pdf"),
    filename: fc.string({ minLength: 1, maxLength: 12 }),
  },
  { requiredKeys: ["type", "data", "media_type"] },
);
export const mediaPart: fc.Arbitrary<ContentPart> = fc.oneof(imagePart, filePart);
export const part: fc.Arbitrary<ContentPart> = fc.oneof(textPart, mediaPart);
/** A valid list: some parts plus at least one media part, in any order. */
export const validList: fc.Arbitrary<ContentPart[]> = fc
  .tuple(fc.array(part, { maxLength: 4 }), mediaPart, fc.nat())
  .map(([ps, m, at]) => {
    const out = [...ps];
    out.splice(at % (out.length + 1), 0, m);
    return out;
  });

export const expectInvalid = (fn: () => unknown, pattern: RegExp): void => {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(InvalidContentPartError);
  expect(thrown).toBeInstanceOf(LLMInvalidRequestError);
  expect((thrown as InvalidContentPartError).errorCode).toBe("INVALID_CONTENT_PART");
  expect((thrown as Error).message).toMatch(pattern);
};
