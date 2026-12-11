// Parsing of stored session values, with the error classes Python's handlers distinguish.
import { pyJsonLoads, pyStr } from "@shyftlabs/continuum-core";
import { SessionMetadata } from "@shyftlabs/continuum-session";

export const named = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });
export const errorMessage = (e: unknown): string => pyStr(e);

/**
 * Parse a stored `:metadata` value. JSON, type and missing-key failures are the "corrupt" class
 * Python catches in add_message (JSONDecodeError, TypeError, KeyError); a bad value inside
 * (e.g. an unparsable timestamp) surfaces as Python's ValueError.
 */
export function parseMetadata(raw: string): SessionMetadata {
  let data: unknown;
  try {
    data = pyJsonLoads(raw);
  } catch (e) {
    throw named("JSONDecodeError", errorMessage(e));
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw named("TypeError", "metadata is not a JSON object");
  }
  for (const key of ["session_id", "created_at", "last_accessed_at"]) {
    if (!(key in data)) throw named("KeyError", `'${key}'`);
  }
  try {
    return SessionMetadata.fromDict(data as Record<string, unknown>);
  } catch (e) {
    throw named("ValueError", errorMessage(e));
  }
}

export const isCorrupt = (e: unknown): boolean =>
  e instanceof Error && ["JSONDecodeError", "TypeError", "KeyError"].includes(e.name);
