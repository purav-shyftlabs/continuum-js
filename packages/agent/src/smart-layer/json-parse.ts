// Parse classifier output: strict JSON, legacy complexity, regex salvage
// (continuum.agent.smart_layer.json_parse).
import { pyRegExp, pyRepr, pySlice, pyStrip } from "@shyftlabs/continuum-core";
import { TierClassifierError } from "./errors.js";
import { PRODUCT_TIERS, type ProductTier, parseProductTier } from "./types.js";

const TIER_RE = pyRegExp('"tier"\\s*:\\s*"([^"]+)"', { ignoreCase: true });
const COMPLEXITY_RE = pyRegExp('"complexity"\\s*:\\s*"([^"]+)"', { ignoreCase: true });
const TIER_WORD = new Map(
  PRODUCT_TIERS.map((t) => [t, new RegExp(`(?<![\\p{L}\\p{N}_])${t}(?![\\p{L}\\p{N}_])`, "u")]),
);

const complexityTier = (cx: string): ProductTier | null => {
  const c = pyStrip(cx.toLowerCase());
  return c === "simple" ? "fast" : c === "complex" ? "balanced" : null;
};

/** Parse a tier from non-empty stripped classifier text; `null` if nothing matched. */
function coerceClassifierTierFromText(text: string): ProductTier | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    const tier = parseProductTier(d.tier);
    if (tier) return tier;
    if (typeof d.complexity === "string") {
      const t = complexityTier(d.complexity);
      if (t) return t;
    }
  }
  const m = TIER_RE.exec(text);
  if (m) {
    const tier = parseProductTier(m[1]);
    if (tier) return tier;
  }
  const c = COMPLEXITY_RE.exec(text);
  if (c) {
    const t = complexityTier(c[1] as string);
    if (t) return t;
  }
  const loose = text.toLowerCase();
  for (const [name, re] of TIER_WORD) if (re.test(loose)) return name;
  return null;
}

/**
 * Parse tier from classifier output.
 *
 * Accepts strict JSON with "tier", legacy "complexity": simple|complex, or regex salvage. Falls
 * back to balanced.
 */
export function parseClassifierJson(raw: string | null | undefined): ProductTier {
  if (!raw || !pyStrip(raw)) return "balanced";
  return coerceClassifierTierFromText(pyStrip(raw)) ?? "balanced";
}

/**
 * Parse tier from classifier output; throw TierClassifierError if empty or unparseable.
 *
 * Used after a classifier LLM call so a silent balanced fallback cannot mask failures.
 */
export function parseClassifierTierStrict(raw: string | null | undefined): ProductTier {
  if (!raw || !pyStrip(raw))
    throw new TierClassifierError("Tier classifier returned empty content");
  const s = pyStrip(raw);
  const t = coerceClassifierTierFromText(s);
  if (t === null) {
    throw new TierClassifierError(
      `Tier classifier output did not contain a valid tier (snippet): ${pyRepr(pySlice(s, 0, 400))}`,
    );
  }
  return t;
}
