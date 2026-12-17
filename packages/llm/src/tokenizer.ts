// `@shyftlabs/continuum-llm/tokenizer`: side-effect entry that registers js-tiktoken as the token counter of
// ContextWindowManager.countTokens, so counts match Python's tiktoken. It is a separate entry because
// the rank tables are large (several MB); without it, counting uses the chars // 4 estimate.
//
// Model → encoding follows Python tiktoken 0.14.0 (`tiktoken.model`): an exact match, then the
// first matching prefix, else KeyError, on which context_window falls back to cl100k_base.
//
// The split patterns are tiktoken 0.14.0's own (tiktoken_ext/openai_public.py), not js-tiktoken's
// older ones, translated to JS: `\s` is Rust's Unicode White_Space (JS `\s` misses U+0085 and adds
// U+FEFF), `(?i:...)` is spelled out with Rust's simple case folding (s also matches U+017F), and
// the possessive quantifiers are dropped (no alternative here can backtrack differently).
//
// Memory (TS-only, same counts): the six rank tables (about 10 MB of heap as module strings) load only
// when their encoding is first used, and are released once parsed; each encoding keeps its ranks in
// a compact BpeTable (bpe-table.ts) instead of js-tiktoken's two Maps.
import type { Tiktoken } from "js-tiktoken/lite";
import { BpeTable, LeanTiktoken } from "./bpe-table.js";
import { type EncoderForModel, setTokenizer } from "./context-window.js";
import { ensureRanks, loadRanks } from "./tokenizer-ranks.js";

const S = "\\p{White_Space}";
const NS = "\\P{White_Space}";
const R50K_PAT = `'(?:[sdmt]|ll|ve|re)| ?\\p{L}+| ?\\p{N}+| ?[^${S}\\p{L}\\p{N}]+|${S}+$|${S}+(?!${NS})|${S}`;
const CL100K_PAT =
  `'(?:[sdmtSDMT\\u017f]|[lL][lL]|[vV][eE]|[rR][eE])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}` +
  `| ?[^${S}\\p{L}\\p{N}]+[\\r\\n]*|${S}+$|${S}*[\\r\\n]|${S}+(?!${NS})|${S}`;
const CONTRACTION = "(?:'[sS\\u017f]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])?";
const UPPER = "[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]";
const LOWER = "[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]";
const O200K_PAT = [
  `[^\\r\\n\\p{L}\\p{N}]?${UPPER}*${LOWER}+${CONTRACTION}`,
  `[^\\r\\n\\p{L}\\p{N}]?${UPPER}+${LOWER}*${CONTRACTION}`,
  "\\p{N}{1,3}",
  ` ?[^${S}\\p{L}\\p{N}]+[\\r\\n/]*`,
  `${S}*[\\r\\n]+`,
  `${S}+(?!${NS})`,
  `${S}+`,
].join("|");

/** Encoding name -> [js-tiktoken rank file, split pattern]. */
const RANKS: Record<string, [string, string]> = {
  gpt2: ["gpt2", R50K_PAT],
  r50k_base: ["r50k_base", R50K_PAT],
  p50k_base: ["p50k_base", R50K_PAT],
  p50k_edit: ["p50k_edit", R50K_PAT],
  cl100k_base: ["cl100k_base", CL100K_PAT],
  o200k_base: ["o200k_base", O200K_PAT],
  o200k_harmony: ["o200k_base", O200K_PAT],
};

const MODEL_PREFIX_TO_ENCODING: ReadonlyArray<readonly [string, string]> = [
  ["o1-", "o200k_base"],
  ["o3-", "o200k_base"],
  ["o4-mini-", "o200k_base"],
  ["gpt-5", "o200k_base"],
  ["gpt-4.5-", "o200k_base"],
  ["gpt-4.1-", "o200k_base"],
  ["chatgpt-4o-", "o200k_base"],
  ["gpt-4o-", "o200k_base"],
  ["gpt-4-", "cl100k_base"],
  ["gpt-3.5-turbo-", "cl100k_base"],
  ["gpt-35-turbo-", "cl100k_base"],
  ["gpt-oss-", "o200k_harmony"],
  ["ft:gpt-4o", "o200k_base"],
  ["ft:gpt-4", "cl100k_base"],
  ["ft:gpt-3.5-turbo", "cl100k_base"],
  ["ft:davinci-002", "cl100k_base"],
  ["ft:babbage-002", "cl100k_base"],
];

const R50K = [
  "text-davinci-001",
  "text-curie-001",
  "text-babbage-001",
  "text-ada-001",
  "davinci",
  "curie",
  "babbage",
  "ada",
  "text-similarity-davinci-001",
  "text-similarity-curie-001",
  "text-similarity-babbage-001",
  "text-similarity-ada-001",
  "text-search-davinci-doc-001",
  "text-search-curie-doc-001",
  "text-search-babbage-doc-001",
  "text-search-ada-doc-001",
  "code-search-babbage-code-001",
  "code-search-ada-code-001",
];
const P50K = [
  "text-davinci-003",
  "text-davinci-002",
  "code-davinci-002",
  "code-davinci-001",
  "code-cushman-002",
  "code-cushman-001",
  "davinci-codex",
  "cushman-codex",
];
const CL100K = [
  "gpt-4",
  "gpt-3.5-turbo",
  "gpt-3.5",
  "gpt-35-turbo",
  "davinci-002",
  "babbage-002",
  "text-embedding-ada-002",
  "text-embedding-3-small",
  "text-embedding-3-large",
];
const MODEL_TO_ENCODING = new Map<string, string>([
  ...["o1", "o3", "o4-mini", "gpt-5", "gpt-4.1", "gpt-4o"].map((m) => [m, "o200k_base"] as const),
  ...CL100K.map((m) => [m, "cl100k_base"] as const),
  ...P50K.map((m) => [m, "p50k_base"] as const),
  ...R50K.map((m) => [m, "r50k_base"] as const),
  ["text-davinci-edit-001", "p50k_edit"],
  ["code-davinci-edit-001", "p50k_edit"],
  ["gpt2", "gpt2"],
  ["gpt-2", "gpt2"],
]);

/** Python `tiktoken.model.encoding_name_for_model`, or null where Python raises KeyError. */
export function encodingNameForModel(model: string): string | null {
  const exact = MODEL_TO_ENCODING.get(model);
  if (exact) return exact;
  for (const [prefix, name] of MODEL_PREFIX_TO_ENCODING) {
    if (model.startsWith(prefix)) return name;
  }
  return null;
}

// o200k_harmony = o200k_base ranks plus the harmony special tokens (tiktoken_ext.openai_public).
function harmonySpecials(): Record<string, number> {
  const named: Record<string, number> = {
    "<|startoftext|>": 199998,
    "<|endoftext|>": 199999,
    "<|reserved_200000|>": 200000,
    "<|reserved_200001|>": 200001,
    "<|return|>": 200002,
    "<|constrain|>": 200003,
    "<|reserved_200004|>": 200004,
    "<|channel|>": 200005,
    "<|start|>": 200006,
    "<|end|>": 200007,
    "<|message|>": 200008,
    "<|reserved_200009|>": 200009,
    "<|reserved_200010|>": 200010,
    "<|reserved_200011|>": 200011,
    "<|call|>": 200012,
  };
  for (let i = 200013; i < 201088; i++) named[`<|reserved_${i}|>`] = i;
  return named;
}

const encodings = new Map<string, Tiktoken>();

/** The encoding by tiktoken name, built once (rank parsing is costly). */
export function encodingByName(name: string): Tiktoken {
  let enc = encodings.get(name);
  if (!enc) {
    const entry = Object.hasOwn(RANKS, name) ? RANKS[name] : undefined;
    if (!entry) throw new Error(`Unknown encoding ${name}`);
    const [file, patStr] = entry;
    if (name === "o200k_harmony") {
      // Parsing the o200k rank table takes seconds (over 30 s on a loaded Deno), so harmony reuses
      // o200k_base's rank table and adds only its special tokens.
      const base = encodingByName("o200k_base") as LeanTiktoken;
      const specials = (base as unknown as { specialTokens: Record<string, number> }).specialTokens;
      enc = new LeanTiktoken(
        { special_tokens: specials, pat_str: patStr },
        base.table,
        harmonySpecials(),
      );
    } else {
      // Only this rank table is loaded, and nothing keeps its text once it is parsed.
      const ranks = loadRanks(file);
      const table = new BpeTable(ranks.bpe_ranks);
      enc = new LeanTiktoken({ special_tokens: ranks.special_tokens, pat_str: patStr }, table);
    }
    encodings.set(name, enc);
  }
  return enc;
}

/** `encoding_for_model(model)`, or `cl100k_base` for a model tiktoken does not know. */
export const encoderForModel: EncoderForModel = (model) =>
  encodingByName(encodingNameForModel(model) ?? "cl100k_base");

/** Make the rank table behind `model`'s encoding ready (see `ensureRanks`). */
export const preloadForModel: (model: string) => Promise<void> = (model) => {
  const entry = RANKS[encodingNameForModel(model) ?? "cl100k_base"];
  return entry ? ensureRanks(entry[0]) : Promise.resolve();
};

setTokenizer(encoderForModel, preloadForModel);
