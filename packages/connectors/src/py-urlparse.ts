// Port of CPython 3.13 urllib.parse.urlsplit(url).hostname: the netloc split, validation and
// hostname extraction, without WHATWG normalisation. The WHATWG URL parser treats "\" as a path
// separator and rewrites "127.1" to "127.0.0.1", so it disagrees with Python about which host a URI
// names, which would change the LOCAL_DOCKER / CUSTOM decision behind the credential check.
import type * as Net from "node:net";
import { nodeBuiltin } from "@shyftlabs/continuum-core";

// Loaded when a hostname is checked, so edge bundles carry no node:* import.
const net = (): typeof Net => nodeBuiltin<typeof Net>("node:net");

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const IPV_FUTURE = /^v[a-fA-F0-9]+\.[^\n]+$/;

function valueError(message: string): never {
  throw Object.assign(new RangeError(message), { pyName: "ValueError" });
}

function partition(s: string, sep: string): [string, boolean, string] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, false, ""] : [s.slice(0, i), true, s.slice(i + sep.length)];
}

function checkBracketedHost(hostname: string): void {
  if (hostname.startsWith("v")) {
    if (!IPV_FUTURE.test(hostname)) valueError("IPvFuture address is invalid");
  } else if (net().isIPv4(hostname)) {
    valueError("An IPv4 address cannot be in brackets");
  } else if (!net().isIPv6(hostname)) {
    valueError(`'${hostname}' does not appear to be an IPv4 or IPv6 address`);
  }
}

function checkBracketedNetloc(netloc: string): void {
  const hostAndPort = netloc.slice(netloc.lastIndexOf("@") + 1);
  const [before, open, bracketed] = partition(hostAndPort, "[");
  let hostname = before;
  if (open) {
    if (before) valueError("Invalid IPv6 URL");
    const [inner, , port] = partition(bracketed, "]");
    if (port && !port.startsWith(":")) valueError("Invalid IPv6 URL");
    hostname = inner;
  } else {
    hostname = partition(hostAndPort, ":")[0];
  }
  checkBracketedHost(hostname);
}

function checkNetloc(netloc: string): void {
  if (!netloc || [...netloc].every((c) => c.charCodeAt(0) < 0x80)) return;
  // Characters such as U+2100 expand to "a/c" under NFKC (IDNA's equivalence).
  const n = netloc.replace(/[@:#?]/g, "");
  const normalised = n.normalize("NFKC");
  if (n !== normalised && /[/?#@:]/.test(normalised)) {
    valueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}

/**
 * `urlparse(url).hostname` as CPython 3.13 computes it: `null` when the URL has no host.
 * @throws RangeError (`pyName` "ValueError") where `urlsplit` raises ValueError.
 */
export function urlparseHostname(raw: string): string | null {
  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) <= 0x20) start++; // C0 controls and space
  let url = raw.slice(start).replace(/[\t\r\n]/g, "");
  const colon = url.indexOf(":");
  if (colon > 0 && SCHEME.test(url.slice(0, colon))) url = url.slice(colon + 1);
  if (!url.startsWith("//")) return null;
  const end = url.slice(2).search(/[/?#]/);
  const netloc = end < 0 ? url.slice(2) : url.slice(2, 2 + end);
  const open = netloc.includes("[");
  if (open !== netloc.includes("]")) valueError("Invalid IPv6 URL");
  if (open) checkBracketedNetloc(netloc);
  checkNetloc(netloc);

  const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
  const [, hasBracket, bracketed] = partition(hostinfo, "[");
  const hostname = hasBracket ? partition(bracketed, "]")[0] : partition(hostinfo, ":")[0];
  if (!hostname) return null;
  const [name, hasZone, zone] = partition(hostname, "%");
  return name.toLowerCase() + (hasZone ? `%${zone}` : "");
}
