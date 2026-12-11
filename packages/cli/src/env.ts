// Port of the managed `.env` writer and MinIO secret bootstrap of continuum/cli.py. The `.env` file
// is shared with Python users, so the text written here is byte-identical to Python's.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { PY_WHITESPACE_CLASS, pyRepr, pyStrip } from "@shyftlabs/continuum-core";
import { PROFILES, type ProfileSpec } from "./compose.js";

/** First line of the managed `.env` block. */
export const MANAGED_BEGIN = "# >>> continuum managed >>>";
/** Last line of the managed `.env` block. */
export const MANAGED_END = "# <<< continuum managed <<<";

// Python `\n?BEGIN.*?END\n?` with re.DOTALL.
const MANAGED_BLOCK_RE = /\n?# >>> continuum managed >>>[\s\S]*?# <<< continuum managed <<<\n?/g;

const S = `[${PY_WHITESPACE_CLASS}]`;

/**
 * Python `^\s*KEY=(.*)$` under re.MULTILINE: `^`/`$` only at `\n` and `.` is anything but `\n`
 * (JS `m` mode would also split at `\r`, U+2028 and U+2029).
 */
const keyLine = (key: string, flags = ""): RegExp =>
  new RegExp(`(?<=^|\\n)${S}*${key}=([^\\n]*)(?=\\n|$)`, flags);

/** Python `Path.read_text()`: universal newlines turn `\r\n` and `\r` into `\n`. */
export function readText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n?/g, "\n") : "";
}

const profileSpec = (profile: string): ProfileSpec => {
  const spec = Object.hasOwn(PROFILES, profile) ? PROFILES[profile] : undefined;
  if (!spec) throw Object.assign(new Error(pyRepr(profile)), { name: "KeyError" });
  return spec;
};

/** Render the delimited `.env` block for `profile` (no surrounding newlines). */
export function renderManagedBlock(profile: string): string {
  const spec = profileSpec(profile);
  return [
    MANAGED_BEGIN,
    `# Managed by \`continuum up ${profile}\` — edits inside this block are overwritten.`,
    ...Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
    MANAGED_END,
  ].join("\n");
}

/** Return the value a user assigned to `key` in `text` (outside any block), or null. */
export function _userValue(text: string, key: string): string | null {
  const match = keyLine(key).exec(text);
  return match ? pyStrip(match[1] ?? "") : null;
}

/**
 * Write/refresh the managed block in `envPath` for `profile`.
 *
 * Idempotent: re-running with the same profile is a no-op; switching profiles replaces the block.
 * Content outside the markers is preserved. Returns a list of human-readable warnings (e.g. a
 * managed key the user pinned to a different value outside the block, which the SDK will read
 * instead).
 */
export function applyManagedEnv(envPath: string, profile: string): string[] {
  const spec = profileSpec(profile);
  let outside = readText(envPath).replace(MANAGED_BLOCK_RE, "");

  const warnings: string[] = [];
  for (const [key, want] of Object.entries(spec.env)) {
    const have = _userValue(outside, key);
    if (have !== null && have !== want) {
      warnings.push(
        `${key} is set to ${pyRepr(have)} outside the managed block; ` +
          `the '${profile}' profile expects ${pyRepr(want)}. Your value wins — ` +
          "remove it to let the profile manage it.",
      );
    }
  }

  const block = renderManagedBlock(profile);
  outside = outside.replace(/\n+$/, "");
  writeFileSync(envPath, outside ? `${outside}\n\n${block}\n` : `${block}\n`, "utf8");
  return warnings;
}

/** Placeholder/weak MinIO passwords the auto-generator should replace. */
const WEAK_MINIO_SECRETS = new Set(["", "miniosecret"]);

/** True if `value` is missing, blank, or a known-weak MinIO placeholder. */
export function _isWeakMinioSecret(value: string | null | undefined): boolean {
  if (value == null) return true;
  const lowered = pyStrip(value).toLowerCase();
  return WEAK_MINIO_SECRETS.has(lowered) || lowered.includes("changeme");
}

/**
 * Ensure a strong `MINIO_ROOT_PASSWORD` exists before compose interpolates it.
 *
 * The bundled Langfuse stack makes `MINIO_ROOT_PASSWORD` a hard requirement, single-sourced across
 * MinIO and Langfuse. To keep the quick-start frictionless while never shipping a weak default,
 * generate a strong value when the operator hasn't set one — persisted OUTSIDE the managed block so
 * it survives, is user-editable, and is never clobbered by `continuum up`.
 *
 * An explicit strong value (shell export or `.env`) always wins and is left untouched. Returns
 * human-readable messages to print (empty when nothing to do).
 */
export function ensureMinioSecret(envPath: string): string[] {
  // A strong value exported in the shell wins and can't be improved via .env.
  const shell = process.env.MINIO_ROOT_PASSWORD;
  if (shell !== undefined && !_isWeakMinioSecret(shell)) return [];
  if (shell !== undefined) {
    // set but weak — compose uses the shell value over .env
    return [
      "warning: MINIO_ROOT_PASSWORD is set to a weak value in your shell " +
        "environment; unset it and re-run — Docker Compose uses the shell " +
        "value over .env, so it cannot be secured here.",
    ];
  }

  const text = readText(envPath);
  const existing = _userValue(text.replace(MANAGED_BLOCK_RE, ""), "MINIO_ROOT_PASSWORD");
  if (existing !== null && !_isWeakMinioSecret(existing)) return [];

  const generated = randomBytes(32).toString("hex");
  let newText: string;
  if (existing !== null) {
    // Replace the weak line in place (preserves position outside the block).
    newText = text.replace(
      keyLine("MINIO_ROOT_PASSWORD"),
      () => `MINIO_ROOT_PASSWORD=${generated}`,
    );
  } else {
    const sep = text === "" || text.endsWith("\n") ? "" : "\n";
    newText =
      `${text}${sep}` +
      "# Auto-generated strong MinIO root password (used by MinIO and\n" +
      "# Langfuse's S3 client — single source of truth). Edit to rotate,\n" +
      "# then recreate the MinIO container (continuum down && continuum up).\n" +
      `MINIO_ROOT_PASSWORD=${generated}\n`;
  }
  writeFileSync(envPath, newText, "utf8");
  return [
    "Generated a strong MINIO_ROOT_PASSWORD and saved it to .env " +
      "(no secure MinIO secret was set).",
  ];
}
