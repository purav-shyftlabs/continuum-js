// Port of continuum/tools/util.py `MCPUtil._extract_mcp_content` and the pydantic
// `model_dump(mode="json")` of MCP content items (spec 04 section 3, items 5 and 7).
import { getLogger, isPlainObject, pyJsonDumps, pyStr } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.tools.util");

// Field order of the mcp 1.30 pydantic models; `_meta` is exposed as `meta`.
const CONTENT_FIELDS: Record<string, readonly string[]> = {
  text: ["type", "text", "annotations", "meta"],
  image: ["type", "data", "mimeType", "annotations", "meta"],
  audio: ["type", "data", "mimeType", "annotations", "meta"],
  resource_link: [
    "name",
    "title",
    "uri",
    "description",
    "mimeType",
    "size",
    "icons",
    "annotations",
    "meta",
    "type",
  ],
  resource: ["type", "resource", "annotations", "meta"],
};
const ANNOTATION_FIELDS = ["audience", "priority"] as const;
const ICON_FIELDS = ["src", "mimeType", "sizes"] as const;

type Dict = Record<string, unknown>;

/** Python truthiness of a decoded JSON value (empty containers and strings are false). */
const pyTruthy = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : isPlainObject(v) ? Object.keys(v).length > 0 : Boolean(v);

/** Known fields in order (absent -> null), then any extra keys, as pydantic `extra="allow"` does. */
function ordered(item: Dict, fields: readonly string[], nested: Dict = {}): Dict {
  const out: Dict = {};
  for (const f of fields) {
    const v = f === "meta" ? (item._meta ?? item.meta) : item[f];
    out[f] = f in nested && isPlainObject(v) ? (nested[f] as (d: Dict) => Dict)(v) : (v ?? null);
  }
  for (const [k, v] of Object.entries(item)) {
    if (k !== "_meta" && !(k in out)) out[k] = v;
  }
  return out;
}

const annotations = (a: Dict) => ordered(a, ANNOTATION_FIELDS);
const resourceContents = (r: Dict) =>
  ordered(
    r,
    "blob" in r && !("text" in r)
      ? ["uri", "mimeType", "meta", "blob"]
      : ["uri", "mimeType", "meta", "text"],
  );

/**
 * Python `item.model_dump(mode="json")` of an MCP content item from the TS SDK's plain object:
 * every model field present (`null` when unset), `_meta` renamed `meta`, mcp 1.30 field order.
 * An item of an unknown type is returned as is, like a plain dict in Python.
 *
 * Known limit: pydantic normalises `AnyUrl` values (`http://a.com` -> `http://a.com/`); `uri` is
 * kept as given.
 */
export function pyModelDumpContent(item: Dict): Dict {
  const fields = CONTENT_FIELDS[item.type as string];
  if (fields === undefined) return item;
  const out = ordered(item, fields, { annotations, resource: resourceContents });
  if (Array.isArray(out.icons)) {
    out.icons = out.icons.map((i) => (isPlainObject(i) ? ordered(i, ICON_FIELDS) : i));
  }
  return out;
}

/** Python `json.loads`; `undefined` when the text is not JSON (NaN/Infinity are not accepted). */
function tryParse(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

function extractText(text: string, out: string[]): void {
  const parsed = tryParse(text);
  if (parsed === undefined) {
    out.push(text); // Not JSON, use as plain text
    return;
  }
  const v = parsed.value;
  if (Array.isArray(v)) {
    for (const inner of v) {
      if (!isPlainObject(inner)) {
        out.push(pyStr(inner));
        continue;
      }
      const innerType = inner.type ?? "";
      const innerText = inner.text ?? "";
      if (innerType === "text" && pyTruthy(innerText)) {
        const data = tryParse(innerText as string);
        out.push(data === undefined ? (innerText as string) : pyJsonDumps(data.value));
      } else if (innerType !== "widget" && innerType !== "ui") {
        out.push(pyJsonDumps(inner));
      }
    }
  } else if (isPlainObject(v)) {
    out.push(pyJsonDumps(v));
  } else {
    out.push(pyStr(v));
  }
}

/**
 * Extract the data useful to the LLM from MCP tool response items: nested JSON in text items is
 * unwrapped, widget/UI items are skipped. Returns one string, or a JSON array for several items.
 */
export function extractMcpContent(contentItems: readonly unknown[] | null | undefined): string {
  if (!contentItems || contentItems.length === 0) return "[]";
  const extracted: string[] = [];
  for (const item of contentItems) {
    try {
      if (!isPlainObject(item))
        throw new TypeError(`'${typeof item}' object has no attribute 'get'`);
      const itemDict = pyModelDumpContent(item);
      const itemType = itemDict.type ?? "";
      if (itemType === "text") {
        const text = itemDict.text ?? "";
        if (pyTruthy(text)) extractText(text as string, extracted);
      } else if (itemType === "resource" || itemType === "embedded") {
        const resource = itemDict.resource ?? {};
        const data = pyTruthy(resource) ? resource : (itemDict.data ?? {});
        if (pyTruthy(data)) {
          extracted.push(pyJsonDumps(data));
        }
      } else if (itemType === "widget" || itemType === "ui") {
        logger.debug("Skipping widget/UI content type: %s", itemType);
      } else {
        extracted.push(pyJsonDumps(itemDict));
      }
    } catch (e) {
      logger.warning("Error extracting MCP content item: %s", e);
      try {
        extracted.push(isPlainObject(item) ? JSON.stringify(item) : pyStr(item));
      } catch {
        // Python: `except Exception: pass`
      }
    }
  }
  if (extracted.length === 0) return "[]";
  if (extracted.length === 1) return extracted[0] as string;
  return pyJsonDumps(extracted.map((t) => (tryParse(t) ?? { value: t }).value));
}
