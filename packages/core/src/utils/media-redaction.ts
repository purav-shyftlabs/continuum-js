// TS-only: keeps base64 media (images and files in multimodal message content) out of logs and
// telemetry. Content parts and their provider forms are swapped for a short placeholder such as
// "[image image/png 12KB]"; inside plain strings, data URLs and long base64 runs are swapped too.
import { isPlainObject } from "../compat/py-repr.js";

type Dict = Record<string, unknown>;

const DATA_URL_RE = /data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=_-]+)/g;
// 256+ base64 characters with no break, mixing upper case, lower case and digits (as encoded
// binary always does), is never prose or an id: it is media or a blob.
const BASE64_RUN_RE = /[A-Za-z0-9+/]{256,}={0,2}/g;
const MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image",
  "file",
  "image_url",
  "document",
  "input_audio",
]);

/** Decoded size of `b64` as a short label (`12KB`, `3B`). */
function sizeLabel(b64: string): string {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
  return bytes < 1024 ? `${bytes}B` : `${Math.round(bytes / 1024)}KB`;
}

/** The placeholder for one media item: `[<kind> <media type> <size>]` (no type when unknown). */
export function mediaPlaceholder(kind: string, mediaType: string, base64: string): string {
  return `[${[kind, mediaType, sizeLabel(base64)].filter(Boolean).join(" ")}]`;
}

/** Replace data URLs and long base64 runs inside a string. */
export function redactMediaString(text: string): string {
  return text
    .replace(DATA_URL_RE, (_m, mt: string, data: string) => mediaPlaceholder("data", mt, data))
    .replace(BASE64_RUN_RE, (run) =>
      /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run)
        ? mediaPlaceholder("base64", "", run)
        : run,
    );
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The placeholder for a media block (our part shape or a provider's), or null if it is not one. */
function blockPlaceholder(block: Dict): string | null {
  const type = block.type;
  if (typeof type !== "string" || !MEDIA_TYPES.has(type)) return null;
  // Every field that can carry the media, in our shape and in OpenAI / Anthropic wire shapes.
  const nested =
    (isPlainObject(block.image_url) && block.image_url) ||
    (isPlainObject(block.file) && block.file) ||
    (isPlainObject(block.source) && block.source) ||
    (isPlainObject(block.input_audio) && block.input_audio) ||
    {};
  const url = str(block.url) || str(nested.url) || str(block.image_url);
  const data = str(block.data) || str(nested.data) || str(nested.file_data);
  const kind = type === "image_url" ? "image" : type === "document" ? "file" : type;
  const fromUrl = /^data:([^;,]+);base64,(.*)$/s.exec(url || data);
  if (fromUrl) return mediaPlaceholder(kind, fromUrl[1] as string, fromUrl[2] as string);
  if (data) {
    const mt = str(block.media_type) || str(nested.media_type) || str(nested.format);
    return mediaPlaceholder(kind, mt, data);
  }
  // An http(s) URL is not inline media; it stays visible like any other text.
  return url ? `[${kind} ${url}]` : null;
}

/**
 * A log- and telemetry-safe copy of `value`: every media block (an image / file content part, or
 * an OpenAI `image_url` / `file` / `input_audio` or Anthropic `image` / `document` block) becomes
 * a placeholder string, and data URLs and long base64 runs in strings are replaced. Arrays and
 * plain objects are walked (cycles are left as is); anything else is returned unchanged. Returns
 * `value` itself when nothing needed replacing.
 */
export function redactMedia<T>(value: T): T {
  return walk(value, new Set()) as T;
}

function walk(value: unknown, seen: Set<object>): unknown {
  if (typeof value === "string") return redactMediaString(value);
  if (!(Array.isArray(value) || isPlainObject(value)) || seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((v) => {
        const r = walk(v, seen);
        if (r !== v) changed = true;
        return r;
      });
      return changed ? out : value;
    }
    const placeholder = blockPlaceholder(value);
    if (placeholder !== null) return placeholder;
    let out: Dict | null = null;
    for (const [k, v] of Object.entries(value)) {
      const r = walk(v, seen);
      if (r !== v) {
        out ??= { ...value };
        out[k] = r;
      }
    }
    return out ?? value;
  } finally {
    seen.delete(value);
  }
}
