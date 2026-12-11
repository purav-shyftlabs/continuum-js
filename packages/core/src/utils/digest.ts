// SHA-256 and HMAC-SHA256 hex digests of strings (@noble/hashes), the only digests the SDK takes.
// TS-only: @noble/hashes is loaded on the first digest, not when the SDK loads. Its utils module
// imports node:crypto (for randomBytes, which the SDK never calls), and node:crypto costs every
// process about 15 ms at startup, while no digest is taken before the first tool registration,
// session or logged content. Where the runtime cannot load it synchronously (no
// process.getBuiltinModule), the import starts when this module loads, as a static import would.
import { canRequireSync, requireSync } from "./require-sync.js";

interface Noble {
  sha256: ((data: Uint8Array) => Uint8Array) & object;
  hmac: (hash: never, key: Uint8Array, data: Uint8Array) => Uint8Array;
  bytesToHex: (bytes: Uint8Array) => string;
  utf8ToBytes: (text: string) => Uint8Array;
}

let noble: Noble | undefined;

function loadSync(): Noble | undefined {
  const sha = requireSync<Pick<Noble, "sha256">>("@noble/hashes/sha256", import.meta.url);
  const mac = requireSync<Pick<Noble, "hmac">>("@noble/hashes/hmac", import.meta.url);
  const utils = requireSync<Pick<Noble, "bytesToHex" | "utf8ToBytes">>(
    "@noble/hashes/utils",
    import.meta.url,
  );
  if (!sha || !mac || !utils) return undefined;
  return { sha256: sha.sha256, hmac: mac.hmac, ...utils };
}

if (!canRequireSync(import.meta.url)) {
  // No synchronous loader on this runtime: import now, as a static import would have.
  void Promise.all([
    import("@noble/hashes/sha256"),
    import("@noble/hashes/hmac"),
    import("@noble/hashes/utils"),
  ]).then(([s, h, u]) => {
    noble ??= {
      sha256: s.sha256,
      hmac: h.hmac as Noble["hmac"],
      bytesToHex: u.bytesToHex,
      utf8ToBytes: u.utf8ToBytes,
    };
  });
}

function lib(): Noble {
  noble ??= loadSync();
  if (!noble) throw new Error("@noble/hashes is not loaded yet");
  return noble;
}

/** Hex SHA-256 of the UTF-8 bytes of `text`. */
export function sha256Hex(text: string): string {
  const n = lib();
  return n.bytesToHex(n.sha256(n.utf8ToBytes(text)));
}

/** Hex HMAC-SHA256 of the UTF-8 bytes of `text` under the UTF-8 bytes of `key`. */
export function hmacSha256Hex(key: string, text: string): string {
  const n = lib();
  return n.bytesToHex(n.hmac(n.sha256 as never, n.utf8ToBytes(key), n.utf8ToBytes(text)));
}
