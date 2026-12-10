// Port of continuum/llm/headroom: prompt compression through the Headroom sidecar (spec 03 WP6).
export {
  _compactMessages,
  CompressionStats,
  HeadroomClient,
  type HeadroomClientOptions,
  HeadroomHTTPError,
  type HeadroomMessage,
} from "./client.js";
export {
  _NullBackend,
  _scanMarkerHashes,
  _unissuedRetrieveText,
  enterRunCompressor,
  exitRunCompressor,
  getHeadroomClient,
  getHeadroomCompressor,
  type HeadroomBackend,
  HeadroomCompressor,
  newRunCompressor,
  RETRIEVE_TOOL,
  RETRIEVE_TOOL_NAME,
  type RunTotals,
  resetHeadroomCompressor,
  useRunCompressorIfEnabled,
} from "./compressor.js";
export {
  _INSTALL_HINT,
  LocalHeadroomClient,
  type LocalHeadroomClientOptions,
} from "./local-client.js";
export { _logRoleEffect } from "./role-effect.js";
export { VERSION } from "./version.js";
