// Port of continuum/session/identity.py: deterministic and HMAC session-id derivation.
//
// A session id is both a storage name (must be deterministic) and a capability (must be
// unguessable). The plaintext key `u:{user_id}` is deterministic but constructible by anyone who
// knows the user id, so with a deployment secret it goes through HMAC-SHA256. A plain hash would not
// help: SHA-256 is public, so the secret is the fix. The secret must be identical in every process
// and stable across restarts; rotating it re-derives every id (same handling as the migration).

import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { validateConversationId, validateUserId } from "@shyftlabs/continuum-core";
import { generateSessionId } from "./types.js";

/** Marks a key produced by the keyed scheme, so hashed and legacy keys differ at a glance. */
export const HASHED_PREFIX = "s_";

// Half of a SHA-256 digest: 128 bits, short enough to read in a log line.
const DIGEST_CHARS = 32;

/**
 * The deterministic plaintext key for these identifiers: `c:{conv}:u:{user}` or `u:{user}`, or null
 * when there is no user id. The `c:`/`u:` prefixes keep a bare user id from colliding with a pair.
 * @throws InvalidIdentifierError for characters unsafe in a storage key fragment.
 */
export function derivePlaintextKey(
  userId: string | null | undefined,
  conversationId: string | null | undefined,
): string | null {
  const user = validateUserId(userId);
  const conv = validateConversationId(conversationId);
  if (conv && user) return `c:${conv}:u:${user}`;
  if (user) return `u:${user}`;
  return null;
}

/** HMAC a derived plaintext key under the deployment secret: `s_` + 32 lowercase hex chars. */
export function hashKey(plaintextKey: string, secret: string): string {
  const digest = bytesToHex(hmac(sha256, utf8ToBytes(secret), utf8ToBytes(plaintextKey)));
  return `${HASHED_PREFIX}${digest.slice(0, DIGEST_CHARS)}`;
}

/**
 * The session id for these inputs: an explicit `sessionId` as is (unvalidated), else the derived
 * key (HMAC'd when a secret is set), else a random UUID4.
 * @throws InvalidIdentifierError when the identifiers are unsafe for a storage key.
 */
export function computeSessionId(
  sessionId: string | null | undefined,
  userId: string | null | undefined,
  conversationId: string | null | undefined,
  { secret }: { secret?: string | null } = {},
): string {
  if (sessionId) return sessionId;
  const plaintext = derivePlaintextKey(userId, conversationId);
  // Anonymous: a random id is already unguessable, so hashing adds nothing.
  if (plaintext === null) return generateSessionId();
  return secret ? hashKey(plaintext, secret) : plaintext;
}

/**
 * The pre-migration plaintext id for these inputs, used for the dual-read when hashing is switched
 * on. Null for an explicit id (never derived) and for an anonymous one (random).
 */
export function legacySessionId(
  sessionId: string | null | undefined,
  userId: string | null | undefined,
  conversationId: string | null | undefined,
): string | null {
  if (sessionId) return null;
  return derivePlaintextKey(userId, conversationId);
}
