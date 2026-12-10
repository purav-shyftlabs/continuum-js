// Port of continuum/security/secrets_guard.py: fail-closed guard for data-store credentials
// (security findings F8 / D2 / D4). When a connector is about to build a client with a missing or
// known-weak credential it refuses to start. `CONTINUUM_ALLOW_INSECURE=1` downgrades the refusal to
// a warning (local development / throwaway CI only).
import { env } from "../compat/env.js";
import { pyLen } from "../compat/py-len.js";
import { pyStrip } from "../compat/py-strip.js";
import { InsecureConfigurationError } from "../exceptions/index.js";
import { getLogger } from "../logging/index.js";

const logger = getLogger("continuum.security.secrets_guard");

/** Environment variable that relaxes the guard from "refuse" to "warn". */
export const ALLOW_INSECURE_ENV = "CONTINUUM_ALLOW_INSECURE";

const TRUTHY: ReadonlySet<string> = new Set(["1", "true", "yes", "on"]);

/** Known-weak shipped defaults (Session Redis password, Qdrant/Milvus token), case-insensitive. */
export const WEAK_SECRETS: ReadonlySet<string> = new Set([
  "sdk123456789", // old committed SESSION_REDIS_PASSWORD (finding D2)
  "myredissecret", // docker-compose.yml Redis default (REDIS_AUTH)
]);

/** Length floor for a credential an attacker can attack offline. */
export const MIN_OFFLINE_SECRET_LENGTH = 32;

/**
 * True if `value` is missing, blank, a mis-parsed `# comment`, shorter than `minLength` (after
 * stripping; opt-in), a known-weak placeholder, or contains "changeme".
 */
export function isWeakSecret(
  value: string | null | undefined,
  { minLength = 0 }: { minLength?: number } = {},
): boolean {
  if (value === null || value === undefined) return true;
  const stripped = pyStrip(value);
  if (!stripped) return true;
  // python-dotenv yields `KEY= # note` as the value "# note"; no generated secret starts with "#".
  if (stripped.startsWith("#")) return true;
  if (minLength && pyLen(stripped) < minLength) return true;
  const lowered = stripped.toLowerCase();
  if (WEAK_SECRETS.has(lowered)) return true;
  return lowered.includes("changeme");
}

function allowInsecure(): boolean {
  return TRUTHY.has(pyStrip(env(ALLOW_INSECURE_ENV) ?? "").toLowerCase());
}

/** Arguments of {@link enforceCredential}. */
export interface EnforceCredentialOptions {
  /** Human-readable store name for the message (e.g. "Session Redis"). */
  service: string;
  credential: string | null | undefined;
  /** The environment variable the operator should set (e.g. SESSION_REDIS_PASSWORD). */
  envVar: string;
  /** Reject anything shorter; pass MIN_OFFLINE_SECRET_LENGTH for offline-attackable secrets. */
  minLength?: number;
}

/**
 * Refuse to proceed when `credential` is missing or a known-weak default.
 * @throws InsecureConfigurationError unless CONTINUUM_ALLOW_INSECURE is set.
 */
export function enforceCredential({
  service,
  credential,
  envVar,
  minLength = 0,
}: EnforceCredentialOptions): void {
  if (!isWeakSecret(credential, { minLength })) return;

  const hint =
    `${service} is configured with a missing or weak credential. Set ` +
    `${envVar} to a strong, unique secret (e.g. \`openssl rand -hex 32\`)`;

  if (allowInsecure()) {
    logger.warning("INSECURE credential allowed via %s=1 — %s.", ALLOW_INSECURE_ENV, hint);
    return;
  }

  throw new InsecureConfigurationError(
    `Refusing to start: ${hint}. To override for local/testing only, set ${ALLOW_INSECURE_ENV}=1.`,
    { configKey: envVar },
  );
}
