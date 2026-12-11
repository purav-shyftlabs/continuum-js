// Deterministic pre-classifier before optional LLM tier classification
// (continuum.agent.smart_layer.heuristics).
import { PY_WHITESPACE_CLASS, pyLen, pyStrip } from "@shyftlabs/continuum-core";
import type { ProductTier } from "./types.js";

/** Frontier-style cues (hardest reasoning / proofs / deep theory). */
const FRONTIER_KEYS = [
  "formal proof",
  "prove that",
  "np-complete",
  "undecidable",
  "measure theory",
  "research paper",
  "novel algorithm",
  "optimization proof",
];

/** Specialist / code-repo cues. */
const SPECIALIST_KEYS = [
  "implement",
  "debug",
  "stack trace",
  "codebase",
  "repository",
  "refactor",
  "unit test",
  "pull request",
  "typescript",
  "python code",
  "stacktrace",
  "compiler error",
];

const DEEP_WORDS = [
  "prove",
  "theorem",
  "architecture",
  "design a system",
  "optimize asymptotically",
  "security audit",
  "threat model",
];

const WORD = new RegExp(`[^${PY_WHITESPACE_CLASS}]+`, "gu");

/**
 * Return a tier if heuristic rules fire; otherwise `null` (run the LLM classifier).
 *
 * Rules (lowercased text): keyword sets → frontier or specialist; very short with no deep wording
 * → nano or fast by length thresholds.
 */
export function heuristicTier(userText: string): ProductTier | null {
  const s = pyStrip(userText).toLowerCase();
  if (!s) return "nano";
  if (FRONTIER_KEYS.some((kw) => s.includes(kw))) return "frontier";
  if (SPECIALIST_KEYS.some((kw) => s.includes(kw))) return "specialist";
  const hasDeep = DEEP_WORDS.some((w) => s.includes(w));
  const n = s.match(WORD)?.length ?? 0; // len(s.split())
  const len = pyLen(s);
  if (n <= 6 && len < 80 && !hasDeep) return n <= 3 && len < 40 ? "nano" : "fast";
  return null;
}
