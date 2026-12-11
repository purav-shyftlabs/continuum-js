// Port of continuum/tools/util.py L1-91: provider-valid `<server>__<tool>` names.

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { getLogger, pyLen, pySlice } from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.tools.util");

// OpenAI and Anthropic both constrain function names to ^[a-zA-Z0-9_-]{1,64}$.
export const MAX_TOOL_NAME_LENGTH = 64;
export const NAMESPACE_SEPARATOR = "__";
const INVALID_NAME_CHARS_RE = /[^a-zA-Z0-9_-]+/g;
// Length of the disambiguating hash appended when a prefix must be truncated.
const TRUNCATION_HASH_LENGTH = 6;

/** Collapse runs of provider-invalid characters into a single underscore, then strip `_`. */
export function sanitizeNameComponent(name: string): string {
  return name.replace(INVALID_NAME_CHARS_RE, "_").replace(/^_+|_+$/g, "");
}

/**
 * Build a provider-valid `<server>__<tool>` name. The tool name is kept verbatim; the server prefix
 * absorbs the length budget and, when truncated, gains a digest of the *full* server name so two
 * long names differing only late do not collide.
 */
export function buildNamespacedToolName(serverName: string, toolName: string): string {
  let prefix = sanitizeNameComponent(serverName);
  const budget = MAX_TOOL_NAME_LENGTH - pyLen(toolName) - NAMESPACE_SEPARATOR.length;

  if (budget <= 0) {
    logger.warning(
      "Tool name '%s' leaves no room for a server namespace within %s characters; the provider may reject it.",
      toolName,
      MAX_TOOL_NAME_LENGTH,
    );
    return `${prefix}${NAMESPACE_SEPARATOR}${toolName}`;
  }

  // The sanitised prefix is ASCII, so code units are code points here.
  if (prefix.length > budget) {
    const digest = bytesToHex(sha256(utf8ToBytes(serverName))).slice(0, TRUNCATION_HASH_LENGTH);
    const keep = budget - TRUNCATION_HASH_LENGTH - 1; // room for the "_" before the digest
    prefix = `${pySlice(prefix, null, keep).replace(/_+$/, "")}_${digest}`;
  }

  return `${prefix}${NAMESPACE_SEPARATOR}${toolName}`;
}
