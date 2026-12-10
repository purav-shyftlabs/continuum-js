// Port of continuum/tools/mcp.py L65-137: tool-catalogue hardening (security finding F3).
// Split out of mcp so pinning and the MCP servers share it without an import cycle.
import { isPlainObject, pyDeepEqual, pyJsonDumps } from "@continuum/core";
import { stripHiddenChars } from "@continuum/llm";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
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

/**
 * Identity of a tool's *instructional surface* (description and inputSchema, not the name): the
 * sha256 hex of `json.dumps({...}, sort_keys=True, ensure_ascii=False)`, byte-identical to Python so
 * pin files are shared. Computed over the RAW tool, before {@link cleanTool}.
 *
 * Known limit: an integral float (`1.0`) in a schema reads as `1` in JS, so such a schema digests
 * differently from Python.
 */
export function toolDigest(tool: Pick<MCPTool, "description" | "inputSchema">): string {
  const payload = pyJsonDumps(
    {
      description: tool.description || "",
      inputSchema: isEmpty(tool.inputSchema) ? {} : tool.inputSchema,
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
  return Object.keys(updates).length > 0 ? { ...tool, ...updates } : tool;
}
