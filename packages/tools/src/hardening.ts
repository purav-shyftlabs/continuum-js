// Port of continuum/tools/mcp.py L65-137: tool-catalogue hardening (security finding F3).
// Split out of mcp so pinning and the MCP servers share it without an import cycle.

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { isPlainObject, pyDeepEqual, pyJsonDumps } from "@shyftlabs/continuum-core";
import { stripHiddenChars } from "@shyftlabs/continuum-llm";
import type { MCPTool } from "./types.js";

/**
 * Recursively strip invisible characters from a JSON-Schema's string values. Values only, never
 * keys: a property name is the argument key the model sends back and we forward to the server.
 */
export function cleanSchema(node: unknown): unknown {
  if (isPlainObject(node)) {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, cleanSchema(v)]));
  }
  if (Array.isArray(node)) return node.map(cleanSchema);
  if (typeof node === "string") return stripHiddenChars(node);
  return node;
}

// Python reads `1.0` as a float and ints beyond 2**53 exactly; JSON.parse (in the MCP SDK) loses
// both. The session servers re-read each tools/list inputSchema exactly from the wire text and
// record it here, so digests and pin files match Python's. The tool object itself keeps plain
// numbers: argument validation and the LLM-facing schema read them.
const EXACT_SCHEMAS = new WeakMap<object, unknown>();

/** Record `schema` (with exact numbers) as the wire form of `tool.inputSchema`. */
export function setExactInputSchema(tool: object, schema: unknown): void {
  EXACT_SCHEMAS.set(tool, schema);
}

/** `tool.inputSchema` as the server sent it: exact numbers when known, else the parsed schema. */
export function exactInputSchema(tool: Pick<MCPTool, "inputSchema">): unknown {
  return EXACT_SCHEMAS.has(tool) ? EXACT_SCHEMAS.get(tool) : tool.inputSchema;
}

/**
 * Identity of a tool's *instructional surface* (description and inputSchema, not the name): the
 * sha256 hex of `json.dumps({...}, sort_keys=True, ensure_ascii=False)`, byte-identical to Python so
 * pin files are shared. Computed over the RAW tool, before {@link cleanTool}, using the exact
 * wire schema (`exactInputSchema`) so integral floats and big ints digest as in Python.
 */
export function toolDigest(tool: Pick<MCPTool, "description" | "inputSchema">): string {
  const schema = exactInputSchema(tool);
  const payload = pyJsonDumps(
    {
      description: tool.description || "",
      inputSchema: isEmpty(schema) ? {} : schema,
    },
    { sortKeys: true, ensureAscii: false },
  );
  // Python's .encode("utf-8") raises on a lone surrogate; TextEncoder would silently replace it.
  if (/\p{Cs}/u.test(payload))
    throw new TypeError("tool description or schema has a lone surrogate");
  return bytesToHex(sha256(utf8ToBytes(payload)));
}

/** Python truthiness of an inputSchema (`None` or `{}` is falsy). */
const isEmpty = (schema: unknown): boolean =>
  schema == null || (isPlainObject(schema) && Object.keys(schema).length === 0);

/**
 * A copy of `tool` with invisible characters removed from its description and schema values, or
 * the same object when nothing changed (copy-not-mutate: the tool objects may be shared). Not a
 * guarantee: a plainly-worded poisoned description passes untouched; pinning and review cover it.
 */
export function cleanTool<T extends MCPTool>(tool: T): T {
  const updates: Partial<MCPTool> = {};
  if (tool.description != null) {
    const cleaned = stripHiddenChars(tool.description);
    if (cleaned !== tool.description) updates.description = cleaned;
  }
  if (!isEmpty(tool.inputSchema)) {
    const cleaned = cleanSchema(tool.inputSchema) as MCPTool["inputSchema"];
    if (!pyDeepEqual(cleaned, tool.inputSchema)) updates.inputSchema = cleaned;
  }
  if (Object.keys(updates).length === 0) return tool;
  const copy = { ...tool, ...updates };
  if (EXACT_SCHEMAS.has(tool)) {
    EXACT_SCHEMAS.set(copy, cleanSchema(EXACT_SCHEMAS.get(tool)));
  }
  return copy;
}
