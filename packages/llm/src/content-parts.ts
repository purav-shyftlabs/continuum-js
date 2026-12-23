// TS-only multimodal message content: text, image and file parts in a user message, their
// validation, and their mapping to each provider's wire format. Plain string content never passes
// through here, and a list holding no image/file part is left exactly as Python leaves it, so every
// string-content wire format (Redis session JSON, traces, events) stays byte-identical to Python.
import { isPlainObject, redactMedia } from "@shyftlabs/continuum-core";
import { z } from "zod";
import { LLMInvalidRequestError } from "./exceptions.js";

/** A text part. */
export interface TextContentPart {
  type: "text";
  text: string;
}

/**
 * An image part: either `url` (an http(s) URL or a `data:` URL) or base64 `data` with its
 * `media_type` (e.g. `image/png`). `detail` is OpenAI's resolution hint; other providers ignore it.
 */
export interface ImageContentPart {
  type: "image";
  url?: string;
  data?: string;
  media_type?: string;
  detail?: "auto" | "low" | "high";
}

/** A file part (a PDF): base64 `data` (or a `data:` URL) with its `media_type`. */
export interface FileContentPart {
  type: "file";
  data: string;
  media_type: string;
  filename?: string;
}

/** One part of a multimodal message. */
export type ContentPart = TextContentPart | ImageContentPart | FileContentPart;

/** Message content: a plain string (the Python-compatible form) or a list of parts. */
export type MessageContent = string | ContentPart[];

/** Image media types every provider accepts. */
export const IMAGE_MEDIA_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];
/** File media types every provider accepts (OpenAI file parts take PDFs only). */
export const FILE_MEDIA_TYPES: readonly string[] = ["application/pdf"];

/** Fixed token estimate for one image (OpenAI's cost of a high-detail 1024x1024 image). */
export const IMAGE_TOKEN_ESTIMATE = 765;
/** Fixed token estimate for one file part. */
// shortcut: a flat per-file cost, not per page; switch to the provider's count_tokens if long PDFs
// must be budgeted exactly.
export const FILE_TOKEN_ESTIMATE = 1500;

/**
 * Raised when message content parts are malformed, use a media type or URL scheme that is not
 * allowed, or sit where a provider cannot take them. Thrown before any request is sent; the
 * message names the part (`content[1].url`) and never quotes base64 data.
 */
export class InvalidContentPartError extends LLMInvalidRequestError {
  static {
    InvalidContentPartError.prototype.name = "InvalidContentPartError";
  }
  static override readonly defaultMessage: string = "Invalid message content part";
  static override readonly defaultErrorCode: string = "INVALID_CONTENT_PART";
}

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => isPlainObject(v);
function fail(msg: string): never {
  throw new InvalidContentPartError(msg);
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/s;

/** Split a `data:<media>;base64,<data>` URL; null if `url` is not one. */
export function parseDataUrl(url: string): { media_type: string; data: string } | null {
  const m = DATA_URL_RE.exec(url);
  return m ? { media_type: m[1] as string, data: m[2] as string } : null;
}

function checkBase64(data: string, at: string): void {
  if (data.length === 0) fail(`${at}: base64 data is empty`);
  if (data.length % 4 !== 0 || !BASE64_RE.test(data)) {
    fail(`${at}: not valid base64 (standard alphabet, padded, no whitespace or line breaks)`);
  }
}

function checkMediaType(mediaType: unknown, allowed: readonly string[], at: string): void {
  if (typeof mediaType !== "string" || !allowed.includes(mediaType)) {
    const got = typeof mediaType === "string" ? `'${mediaType.slice(0, 40)}'` : "missing";
    fail(`${at}: media type ${got} is not allowed (allowed: ${allowed.join(", ")})`);
  }
}

/** Check inline media (`data`, raw base64 or a data URL) and its declared `media_type`. */
function checkInline(p: Dict, allowed: readonly string[], at: string): void {
  if (typeof p.data !== "string") fail(`${at}.data: must be a base64 string`);
  const data = p.data as string;
  if (p.media_type !== undefined && typeof p.media_type !== "string") {
    fail(`${at}.media_type: must be a string`);
  }
  if (data.startsWith("data:")) {
    const parsed = parseDataUrl(data);
    if (!parsed) fail(`${at}.data: malformed data URL (expected data:<type>;base64,<data>)`);
    const { media_type, data: b64 } = parsed as { media_type: string; data: string };
    checkMediaType(media_type, allowed, `${at}.data`);
    if (p.media_type !== undefined && p.media_type !== media_type) {
      fail(`${at}.media_type: does not match the data URL's type '${media_type}'`);
    }
    checkBase64(b64, `${at}.data`);
    return;
  }
  checkMediaType(p.media_type, allowed, `${at}.media_type`);
  checkBase64(data, `${at}.data`);
}

function checkImageUrl(url: unknown, at: string): void {
  if (typeof url !== "string") fail(`${at}: must be a string`);
  if (/^data:/i.test(url)) {
    const parsed = parseDataUrl(url);
    if (!parsed) fail(`${at}: malformed data URL (expected data:<type>;base64,<data>)`);
    const { media_type, data } = parsed as { media_type: string; data: string };
    checkMediaType(media_type, IMAGE_MEDIA_TYPES, at);
    checkBase64(data, at);
    return;
  }
  // Only these schemes reach a provider: file:, javascript:, blob: and relative paths never do.
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    // An http(s) URL that does not parse is malformed, not a refused scheme.
    const scheme = /^(?!https?:)([a-zA-Z][a-zA-Z0-9+.-]*):/i.exec(url)?.[1];
    fail(
      `${at}: ${scheme ? `URL scheme '${scheme.slice(0, 20)}:'` : "a relative or malformed URL"} is not allowed (use an https or http URL, or a data: URL)`,
    );
  }
}

function checkPart(p: unknown, at: string, role: string): void {
  if (!isDict(p)) fail(`${at}: must be an object, got ${p === null ? "null" : typeof p}`);
  const part = p as Dict;
  const type = part.type;
  if (type === "text") {
    if (typeof part.text !== "string") fail(`${at}.text: must be a string`);
    return;
  }
  if (type !== "image" && type !== "file") {
    const got = typeof type === "string" ? `'${type.slice(0, 40)}'` : "missing";
    fail(`${at}.type: ${got} is not a content part type (use 'text', 'image' or 'file')`);
  }
  if (role !== "user") {
    fail(`${at}: ${type} parts are only allowed in user messages, not '${role.slice(0, 20)}'`);
  }
  if (type === "file") {
    checkInline(part, FILE_MEDIA_TYPES, at);
    return;
  }
  const hasUrl = part.url !== undefined;
  if (hasUrl === (part.data !== undefined))
    fail(`${at}: an image part needs exactly one of url or data`);
  if (part.detail !== undefined && !["auto", "low", "high"].includes(part.detail as string)) {
    fail(`${at}.detail: must be 'auto', 'low' or 'high'`);
  }
  if (hasUrl) {
    if (part.media_type !== undefined)
      checkMediaType(part.media_type, IMAGE_MEDIA_TYPES, `${at}.media_type`);
    checkImageUrl(part.url, `${at}.url`);
    return;
  }
  checkInline(part, IMAGE_MEDIA_TYPES, at);
}

/**
 * Validate a content-part list for a message of `role`; throws {@link InvalidContentPartError}.
 * The list must be non-empty, every entry a valid `text`, `image` or `file` part, image/file parts
 * only on user messages, and at least one part must carry something (media, or non-blank text).
 */
export function validateContentParts(
  content: unknown,
  role = "user",
): asserts content is ContentPart[] {
  if (!Array.isArray(content)) fail("content: must be a string or a list of content parts");
  const parts = content as unknown[];
  if (parts.length === 0) fail("content: a content-part list must not be empty");
  parts.forEach((p, i) => {
    checkPart(p, `content[${i}]`, role);
  });
  const blank = parts.every(
    (p) => (p as Dict).type === "text" && !((p as Dict).text as string).trim(),
  );
  if (blank) fail("content: every part is blank text");
}

/** zod schema of one {@link ContentPart} (the same checks as {@link validateContentParts}). */
export const contentPartSchema: z.ZodType<ContentPart, z.ZodTypeDef, unknown> = z
  .unknown()
  .superRefine((p, ctx) => {
    try {
      checkPart(p, "part", "user");
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
    }
  }) as z.ZodType<ContentPart, z.ZodTypeDef, unknown>;

/** True for an image or file part (in our shape or an already-converted provider shape). */
export function isMediaPart(block: unknown): boolean {
  if (!isDict(block)) return false;
  return ["image", "file", "image_url", "document"].includes(block.type as string);
}

/** Token estimate of a media part: {@link FILE_TOKEN_ESTIMATE} for files, else an image's. */
export function mediaPartTokens(block: unknown): number {
  const type = isDict(block) ? block.type : undefined;
  return type === "file" || type === "document" ? FILE_TOKEN_ESTIMATE : IMAGE_TOKEN_ESTIMATE;
}

/**
 * The text of message content: a string as is; for a part list, the text parts joined by newlines
 * (media parts contribute nothing). Anything else is "".
 */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (p): p is TextContentPart => isDict(p) && p.type === "text" && typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n");
}

/**
 * Message content as readable text for previews, traces and summaries: like {@link contentText},
 * but each media part shows as a placeholder (`[image image/png 12KB]`), never as base64.
 */
export function contentPreview(content: unknown): string {
  if (!Array.isArray(content)) return contentText(content);
  return content
    .map((p) => {
      if (isDict(p) && p.type === "text" && typeof p.text === "string") return p.text;
      const shown = redactMedia(p);
      return typeof shown === "string" ? shown : "";
    })
    .filter((s) => s !== "")
    .join("\n");
}

/** True if `content` is a list holding at least one of our image/file parts (needs mapping). */
export function hasContentParts(content: unknown): content is ContentPart[] {
  return (
    Array.isArray(content) &&
    content.some((p) => isDict(p) && (p.type === "image" || p.type === "file"))
  );
}

const toDataUrl = (data: string, mediaType: string): string =>
  data.startsWith("data:") ? data : `data:${mediaType};base64,${data}`;

/** OpenAI Chat Completions parts (`text`, `image_url`, `file`) of a validated part list. */
export function toOpenAIContent(parts: readonly ContentPart[]): Dict[] {
  return parts.map((p) => {
    if (p.type === "text") return { type: "text", text: p.text };
    if (p.type === "image") {
      const url = p.url ?? toDataUrl(p.data as string, p.media_type as string);
      const image_url: Dict = { url };
      if (p.detail) image_url.detail = p.detail;
      return { type: "image_url", image_url };
    }
    // OpenAI rejects a file_data part without a filename.
    const file: Dict = {
      file_data: toDataUrl(p.data, p.media_type),
      filename: p.filename || "document.pdf",
    };
    return { type: "file", file };
  });
}

/** An Anthropic `source`: base64 for data (or a data URL), `url` for an http(s) URL. */
function anthropicSource(url: string | undefined, data: string, mediaType: string): Dict {
  const parsed = parseDataUrl(url ?? data);
  if (parsed) return { type: "base64", ...parsed };
  return url !== undefined ? { type: "url", url } : { type: "base64", media_type: mediaType, data };
}

/**
 * Anthropic content blocks (`text`, `image`, `document`) of a validated part list. Blank text
 * parts are dropped: Anthropic rejects an empty text block, and the list still holds its media.
 */
export function toAnthropicContent(parts: readonly ContentPart[]): Dict[] {
  const out: Dict[] = [];
  for (const p of parts) {
    if (p.type === "text") {
      if (p.text.trim()) out.push({ type: "text", text: p.text });
    } else if (p.type === "image") {
      out.push({
        type: "image",
        source: anthropicSource(p.url, p.data as string, p.media_type as string),
      });
    } else {
      const block: Dict = {
        type: "document",
        source: anthropicSource(undefined, p.data, p.media_type),
      };
      if (p.filename) block.title = p.filename;
      out.push(block);
    }
  }
  return out;
}

/** A provider family with its own content-part wire format. */
export type ContentPartProvider = "openai" | "gemini" | "anthropic";

/**
 * Message content for `provider`'s wire. Anything but a list holding an image/file part is
 * returned unchanged (Python passes such content through as is). Such a list is validated for
 * `role` and mapped; Gemini's OpenAI-compatible endpoint documents neither file parts nor remote
 * image URLs, so those are refused here rather than with a provider 400.
 */
export function toProviderContent(
  role: unknown,
  content: unknown,
  provider: ContentPartProvider,
): unknown {
  if (!hasContentParts(content)) return content;
  validateContentParts(content, typeof role === "string" ? role : String(role));
  if (provider === "anthropic") return toAnthropicContent(content);
  if (provider === "gemini") {
    content.forEach((p, i) => {
      if (p.type === "file") {
        fail(`content[${i}]: Gemini does not take file parts through its OpenAI-compatible API`);
      }
      if (p.type === "image" && p.url !== undefined && !p.url.startsWith("data:")) {
        fail(
          `content[${i}].url: Gemini takes images as base64 data or a data: URL, not a remote URL`,
        );
      }
    });
  }
  return toOpenAIContent(content);
}
