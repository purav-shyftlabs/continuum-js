// Secret scanner for recorded LLM cassettes (spec 08 section 3.5). Fails on any API key or bearer
// token, and on auth headers the record-time scrubber should have stripped.
//   node scripts/conformance/scan-cassettes.ts [DIR_OR_FILE ...]   (default: conformance/cassettes)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Finding {
  file: string;
  rule: string;
  /** The match with its middle masked, so the report does not leak the secret again. */
  excerpt: string;
}

// Key rules need a left boundary so words like "ask-user" or "risk-assessment" do not match.
const RULES: [string, RegExp][] = [
  ["anthropic-key", /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{8,}/g],
  ["openai-key", /(?<![A-Za-z0-9_-])sk-(?!ant-)[A-Za-z0-9_-]{8,}/g],
  ["google-key", /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g],
  ["bearer-token", /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi],
];
const AUTH_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-api-key",
  "anthropic-version",
  "api-key",
]);

const mask = (s: string): string => (s.length <= 8 ? "****" : `${s.slice(0, 6)}…${s.slice(-2)}`);

function headerFindings(file: string, value: unknown, out: Finding[]): void {
  if (Array.isArray(value)) {
    for (const v of value) headerFindings(file, v, out);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "headers" && v !== null && typeof v === "object") {
        for (const h of Object.keys(v)) {
          if (AUTH_HEADERS.has(h.toLowerCase()))
            out.push({ file, rule: "auth-header", excerpt: h });
        }
      }
      headerFindings(file, v, out);
    }
  }
}

/** Findings for one cassette's text. Non-JSON text is still scanned for secrets. */
export function scanText(text: string, file = "<text>"): Finding[] {
  const out: Finding[] = [];
  for (const [rule, re] of RULES) {
    for (const m of text.matchAll(re)) out.push({ file, rule, excerpt: mask(m[0]) });
  }
  try {
    headerFindings(file, JSON.parse(text), out);
  } catch {
    // not JSON: the regex scan above still applies
  }
  return out;
}

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

export function scanPaths(paths: string[]): Finding[] {
  return paths
    .filter((p) => existsSync(p))
    .flatMap(files)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => scanText(readFileSync(f, "utf8"), f));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const args = process.argv.slice(2);
  const findings = scanPaths(args.length ? args : [join(root, "conformance/cassettes")]);
  for (const f of findings) console.error(`${f.file}: ${f.rule}: ${f.excerpt}`);
  if (findings.length) {
    console.error(`scan-cassettes: ${findings.length} finding(s)`);
    process.exitCode = 1;
  } else {
    console.log("scan-cassettes: clean");
  }
}
