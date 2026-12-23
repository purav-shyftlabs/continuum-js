// TS-only: sign a paused run's state so a resume can tell it was not changed. With a secret
// (RunnerConfig.runStateSecret, env CONTINUUM_RUN_STATE_SECRET) the state handed out by a paused run
// carries `metadata.resume.signature`, an HMAC-SHA256 of the rest of the state, and resuming a state
// whose signature is missing or does not match throws.
import { hmacSha256Hex, isPlainObject } from "@shyftlabs/continuum-core";
import { ValueError } from "@shyftlabs/continuum-llm";

type Dict = Record<string, unknown>;

/** JSON with object keys sorted at every level, so the same state always signs the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The state's `metadata.resume` block, if it has one. */
function resumeBlock(state: Dict): Dict | null {
  const metadata = state.metadata;
  if (!isPlainObject(metadata) || !isPlainObject(metadata.resume)) return null;
  return metadata.resume;
}

/** The HMAC of everything in the state but the signature (callers check the resume block exists). */
function digest(state: Dict, secret: string): string {
  // A JSON copy: no undefined values or non-JSON types reach canonical().
  const copy = JSON.parse(JSON.stringify(state)) as Dict;
  delete (resumeBlock(copy) as Dict).signature;
  return hmacSha256Hex(secret, canonical(copy));
}

/** Add `metadata.resume.signature` to a paused state (in place); a state with no resume block is left as is. */
export function signRunState(state: Dict, secret: string): Dict {
  const block = resumeBlock(state);
  if (block) block.signature = digest(state, secret);
  return state;
}

/** Throw unless the state carries a signature that matches its content. */
export function verifyRunState(state: Dict, secret: string): void {
  const given = resumeBlock(state)?.signature;
  if (typeof given !== "string" || !given) {
    throw new ValueError("resume: the state is not signed (RunnerConfig.runStateSecret is set)");
  }
  const expected = digest(state, secret);
  // Constant time: a timing difference would reveal how much of a forged signature is right.
  let diff = given.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  if (diff !== 0) throw new ValueError("resume: the state's signature does not match its content");
}
