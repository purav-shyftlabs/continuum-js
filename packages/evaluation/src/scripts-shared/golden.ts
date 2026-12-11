// Document-context building of build_golden_dataset.py.
import { pyLen, pyStrip } from "@shyftlabs/continuum-core";
import { sample } from "./random.js";

/** Max total chars of document context sent for Q&A generation (caps very long documents). */
export const MAX_DOC_CHARS = 8000;
/** Max chars per individual chunk (applied in SQL with `left(content, ...)`). */
export const MAX_CHUNK_CHARS = 2000;
/** Max chunks to include from a document. */
export const MAX_CHUNKS_PER_DOC = 6;

/** A pgvector chunk row as the psql CSV returns it (`id`, `source_ref`, `chunk_index`, ...). */
export type ChunkRow = Record<string, string | null>;

/**
 * Concatenate chunks into a single document context string.
 *
 * Caps at MAX_CHUNKS_PER_DOC chunks (a random sample, re-sorted by chunk_index, so later sections
 * are covered) and MAX_DOC_CHARS total. Returns `[contextString, includedChunks]`.
 */
export function buildDocContext(
  chunks: ChunkRow[],
  rng: () => number = Math.random,
): [string, ChunkRow[]] {
  const included =
    chunks.length > MAX_CHUNKS_PER_DOC
      ? sample(rng, chunks, MAX_CHUNKS_PER_DOC).sort(
          (a, b) =>
            Number.parseInt(a.chunk_index ?? "", 10) - Number.parseInt(b.chunk_index ?? "", 10),
        )
      : chunks;
  const parts: string[] = [];
  let total = 0;
  for (const chunk of included) {
    const label = `[CHUNK ${chunk.chunk_index}]\n${pyStrip(chunk.content ?? "")}`;
    if (total + pyLen(label) > MAX_DOC_CHARS) break;
    parts.push(label);
    total += pyLen(label);
  }
  return [parts.join("\n\n"), included.slice(0, parts.length)];
}
