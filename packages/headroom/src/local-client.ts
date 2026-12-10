// Port of continuum/llm/headroom/local_client.py, as a stub (spec 03 section 4.7).
//
// The in-process backend wraps the Python `headroom-ai` library, which has no JavaScript port. The
// class is kept so `getHeadroomClient` keeps Python's code path: construction always throws, so
// local mode falls back to the no-op backend under fail-open and rethrows under fail-closed.
import type { HeadroomBackend } from "./compressor.js";

/** The error text of a `LocalHeadroomClient` construction (Python's `_INSTALL_HINT`, adjusted). */
export const _INSTALL_HINT: string =
  "headroom_mode='local' requires the Python Headroom library, which has no JavaScript port. " +
  "Run the `headroom proxy` sidecar and set HEADROOM_MODE=endpoint.";

/** Options Python's `LocalHeadroomClient` takes; parsed for parity, unused. */
export interface LocalHeadroomClientOptions {
  timeout?: number;
  kompressPrewarm?: boolean;
  kompressExecutionTimeoutMs?: number;
}

/**
 * In-process Headroom backend (`headroom_mode=local`). There is no JavaScript port of the library,
 * so the constructor always throws; use the sidecar (`HEADROOM_MODE=endpoint`) instead.
 */
export class LocalHeadroomClient implements HeadroomBackend {
  declare compress: HeadroomBackend["compress"];
  declare retrieve: HeadroomBackend["retrieve"];
  declare aclose: HeadroomBackend["aclose"];

  constructor(_options: LocalHeadroomClientOptions = {}) {
    throw new Error(_INSTALL_HINT);
  }
}
