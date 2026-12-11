// The user-profile merge and the summary text IntelligentMemoryClient stores (and pre_store_filter
// is shown), as continuum/memory/intelligence.py builds them.
import { pyStr } from "@shyftlabs/continuum-core";
import { pyIter, setKey } from "./intelligence-py.js";
import { truthy } from "./truthy.js";

/** Merge a profile delta: new values win; lists are unioned in order, first occurrence kept. */
export function mergeProfile(
  existing: Record<string, unknown> | null,
  delta: [string, unknown][],
): Record<string, unknown> {
  const updated: Record<string, unknown> = { ...existing };
  for (const [k, v] of delta) {
    const old = updated[k];
    if (Array.isArray(v) && Array.isArray(old)) {
      const seen = new Set<unknown>();
      updated[k] = [...old, ...v].filter((item) => {
        const key = setKey(item);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    } else {
      updated[k] = v;
    }
  }
  return updated;
}

/** A descriptive summary of the profile, so mem0 extracts at least one fact from it. */
export function profileSummary(updated: Record<string, unknown>): string {
  const parts: string[] = [];
  const list = (v: unknown) => pyIter(v).map(pyStr).join(", ");
  if (truthy(updated.employer)) parts.push(`works at ${pyStr(updated.employer)}`);
  if (truthy(updated.expertise_level)) parts.push(`expertise: ${pyStr(updated.expertise_level)}`);
  if (truthy(updated.preferences)) parts.push(`preferences: ${list(updated.preferences)}`);
  if (truthy(updated.communication_style)) {
    parts.push(`communication style: ${pyStr(updated.communication_style)}`);
  }
  if (truthy(updated.last_topics)) parts.push(`recent topics: ${list(updated.last_topics)}`);
  return `User profile — ${parts.length > 0 ? parts.join("; ") : "updated"}`;
}
