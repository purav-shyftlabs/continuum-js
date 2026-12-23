// SHA-256 and HMAC-SHA256 hex digests of strings, the only digests the SDK takes.
// TS-only: on Node, Bun and Deno the runtime's own crypto is used, reached through
// `process.getBuiltinModule` on the first digest (a built-in needs no file in a deploy or bundle, and
// loading node:crypto costs about 15 ms, which a process that never takes a digest does not pay).
// Elsewhere (edge, browser) @noble/hashes is imported when this module loads, by name, so bundlers
// and deploy tracers include it.

interface Digests {
  sha256(text: string): string;
  hmac(key: string, text: string): string;
}

interface NodeCrypto {
  createHash(alg: string): { update(s: string, enc: "utf8"): { digest(enc: "hex"): string } };
  createHmac(
    alg: string,
    key: string,
  ): { update(s: string, enc: "utf8"): { digest(enc: "hex"): string } };
}

let digests: Digests | undefined;

function builtin(): Digests | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule !== "function") return undefined;
  const c = proc.getBuiltinModule("node:crypto") as NodeCrypto | undefined;
  if (!c) return undefined;
  return {
    sha256: (text) => c.createHash("sha256").update(text, "utf8").digest("hex"),
    hmac: (key, text) => c.createHmac("sha256", key).update(text, "utf8").digest("hex"),
  };
}

// Next.js's edge sandbox (it defines `EdgeRuntime`) has a getBuiltinModule that throws when called.
const hasBuiltin =
  typeof (globalThis as { process?: { getBuiltinModule?: unknown } }).process?.getBuiltinModule ===
    "function" && typeof (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime === "undefined";
if (!hasBuiltin) {
  void Promise.all([
    import("@noble/hashes/sha256"),
    import("@noble/hashes/hmac"),
    import("@noble/hashes/utils"),
  ]).then(
    ([{ sha256 }, { hmac }, { bytesToHex, utf8ToBytes }]) => {
      digests ??= {
        sha256: (text) => bytesToHex(sha256(utf8ToBytes(text))),
        hmac: (key, text) => bytesToHex(hmac(sha256, utf8ToBytes(key), utf8ToBytes(text))),
      };
    },
    () => undefined,
  );
}

function lib(): Digests {
  if (hasBuiltin) digests ??= builtin();
  if (!digests) throw new Error("@noble/hashes is not loaded yet");
  return digests;
}

/** Hex SHA-256 of the UTF-8 bytes of `text`. */
export function sha256Hex(text: string): string {
  return lib().sha256(text);
}

/** Hex HMAC-SHA256 of the UTF-8 bytes of `text` under the UTF-8 bytes of `key`. */
export function hmacSha256Hex(key: string, text: string): string {
  return lib().hmac(key, text);
}
