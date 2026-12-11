// TS-only: a compact byte-pair rank table and a js-tiktoken `Tiktoken` that encodes and decodes
// through it, with the same results as js-tiktoken 1.0.21. js-tiktoken keeps a Map keyed by the bytes
// joined with "," plus a Map of 100k Uint8Arrays for decode (about 33 MB for cl100k_base, 60 MB for
// o200k_base); this table keeps the token bytes in one buffer with an open-addressing index (under
// 2 MB for cl100k_base), and builds the rank -> token index for decode on the first decode.
import { Tiktoken, type TiktokenBPE } from "js-tiktoken/lite";

/** Byte-pair ranks: token bytes -> rank, and rank -> token bytes. */
export class BpeTable {
  /** Number of tokens. */
  readonly size: number;
  private readonly bytes: Uint8Array;
  private readonly offsets: Int32Array;
  private readonly ranks: Int32Array;
  private readonly slots: Int32Array; // entry index + 1, 0 = empty
  private readonly mask: number;
  private byRank: Int32Array | null = null; // rank -> entry index + 1, built on first decode

  /** Parse a js-tiktoken `bpe_ranks` string ("! <offset> <base64 token> ..." lines). */
  constructor(bpeRanks: string) {
    // As js-tiktoken: a token listed twice keeps its last rank.
    const tokenRanks = new Map<string, number>();
    for (const line of bpeRanks.split("\n")) {
      if (!line) continue;
      const [, offsetStr, ...tokens] = line.split(" ");
      const offset = Number.parseInt(offsetStr as string, 10);
      for (let i = 0; i < tokens.length; i++) tokenRanks.set(tokens[i] as string, offset + i);
    }
    const decoded: string[] = [];
    let total = 0;
    for (const token of tokenRanks.keys()) {
      const bin = atob(token);
      decoded.push(bin);
      total += bin.length;
    }
    const n = decoded.length;
    this.size = n;
    this.bytes = new Uint8Array(total);
    this.offsets = new Int32Array(n + 1);
    this.ranks = Int32Array.from(tokenRanks.values());
    let cap = 1;
    while (cap < n * 2) cap <<= 1;
    this.slots = new Int32Array(cap);
    this.mask = cap - 1;
    let pos = 0;
    for (let e = 0; e < n; e++) {
      const bin = decoded[e] as string;
      this.offsets[e] = pos;
      for (let i = 0; i < bin.length; i++) this.bytes[pos++] = bin.charCodeAt(i);
      this.offsets[e + 1] = pos;
      let slot = this.hash(this.bytes, pos - bin.length, pos) & this.mask;
      while (this.slots[slot] !== 0) slot = (slot + 1) & this.mask;
      this.slots[slot] = e + 1;
    }
  }

  // FNV-1a over bytes[start, end).
  private hash(b: Uint8Array, start: number, end: number): number {
    let h = 0x811c9dc5;
    for (let i = start; i < end; i++) h = Math.imul(h ^ (b[i] as number), 0x01000193);
    return h >>> 0;
  }

  /** The rank of the token `piece[start, end)`, or undefined. */
  get(piece: Uint8Array, start = 0, end: number = piece.length): number | undefined {
    const len = end - start;
    let slot = this.hash(piece, start, end) & this.mask;
    for (;;) {
      const e = this.slots[slot] as number;
      if (e === 0) return undefined;
      const o = this.offsets[e - 1] as number;
      if ((this.offsets[e] as number) - o === len) {
        let i = 0;
        while (i < len && this.bytes[o + i] === piece[start + i]) i++;
        if (i === len) return this.ranks[e - 1];
      }
      slot = (slot + 1) & this.mask;
    }
  }

  /** The bytes of the token with `rank`, or undefined. */
  bytesOf(rank: number): Uint8Array | undefined {
    if (!this.byRank) {
      let max = -1;
      for (const r of this.ranks) if (r > max) max = r;
      this.byRank = new Int32Array(max + 1);
      this.ranks.forEach((r, e) => {
        (this.byRank as Int32Array)[r] = e + 1;
      });
    }
    const e = Number.isInteger(rank) && rank >= 0 ? this.byRank[rank] : undefined;
    if (!e) return undefined;
    return this.bytes.subarray(this.offsets[e - 1], this.offsets[e]);
  }

  /** Every (token bytes joined with ",", rank) pair: js-tiktoken's rank map, for tests. */
  *entries(): IterableIterator<[string, number]> {
    for (let e = 0; e < this.size; e++) {
      const b = this.bytes.subarray(this.offsets[e], this.offsets[e + 1]);
      yield [b.join(","), this.ranks[e] as number];
    }
  }
}

// js-tiktoken 1.0.21's bytePairMerge / bytePairEncode over the table.
function bytePairEncode(piece: Uint8Array, table: BpeTable): (number | undefined)[] {
  if (piece.length === 1) return [table.get(piece)];
  const parts: { start: number; end: number }[] = Array.from({ length: piece.length }, (_, i) => ({
    start: i,
    end: i + 1,
  }));
  while (parts.length > 1) {
    let minRank: [number, number] | null = null;
    for (let i = 0; i < parts.length - 1; i++) {
      const rank = table.get(
        piece,
        (parts[i] as { start: number }).start,
        (parts[i + 1] as { end: number }).end,
      );
      if (rank == null) continue;
      if (minRank == null || rank < minRank[0]) minRank = [rank, i];
    }
    if (minRank == null) break;
    const i = minRank[1];
    parts[i] = {
      start: (parts[i] as { start: number }).start,
      end: (parts[i + 1] as { end: number }).end,
    };
    parts.splice(i + 1, 1);
  }
  return parts.map((p) => table.get(piece, p.start, p.end)).filter((x) => x != null);
}

/** The js-tiktoken internals `encode` and `decode` use (not in its .d.ts). */
interface TiktokenInternals {
  specialTokens: Record<string, number>;
  inverseSpecialTokens: Record<number, Uint8Array>;
  patStr: string;
  textEncoder: { encode(text: string): Uint8Array };
  textDecoder: { decode(bytes: Uint8Array): string };
}

const specialTokenRegex = (tokens: string[]): RegExp =>
  new RegExp(tokens.map((t) => t.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&")).join("|"), "g");

/** A `Tiktoken` over a {@link BpeTable}: same `encode` / `decode` results, a fraction of the memory. */
export class LeanTiktoken extends Tiktoken {
  /** The rank table (shared by encodings built on the same ranks, e.g. o200k_harmony). */
  readonly table: BpeTable;

  constructor(
    ranks: Omit<TiktokenBPE, "bpe_ranks">,
    table: BpeTable,
    extendedSpecialTokens?: Record<string, number>,
  ) {
    super({ ...ranks, bpe_ranks: "" }, extendedSpecialTokens);
    this.table = table;
  }

  // js-tiktoken 1.0.21's Tiktoken.encode with the table lookups.
  override encode(
    text: string,
    allowedSpecial: string[] | "all" = [],
    disallowedSpecial: string[] | "all" = "all",
  ): number[] {
    const self = this as unknown as TiktokenInternals;
    const regexes = new RegExp(self.patStr, "ug");
    const specialRegex = specialTokenRegex(Object.keys(self.specialTokens));
    const ret: number[] = [];
    const allowedSpecialSet = new Set(
      allowedSpecial === "all" ? Object.keys(self.specialTokens) : allowedSpecial,
    );
    const disallowedSpecialSet = new Set(
      disallowedSpecial === "all"
        ? Object.keys(self.specialTokens).filter((x) => !allowedSpecialSet.has(x))
        : disallowedSpecial,
    );
    if (disallowedSpecialSet.size > 0) {
      const specialMatch = text.match(specialTokenRegex([...disallowedSpecialSet]));
      if (specialMatch != null) {
        throw new Error(
          `The text contains a special token that is not allowed: ${specialMatch[0]}`,
        );
      }
    }
    let start = 0;
    for (;;) {
      let nextSpecial: RegExpExecArray | null = null;
      let startFind = start;
      for (;;) {
        specialRegex.lastIndex = startFind;
        nextSpecial = specialRegex.exec(text);
        if (nextSpecial == null || allowedSpecialSet.has(nextSpecial[0])) break;
        startFind = nextSpecial.index + 1;
      }
      const end = nextSpecial?.index ?? text.length;
      for (const match of text.substring(start, end).matchAll(regexes)) {
        const piece = self.textEncoder.encode(match[0]);
        const token = this.table.get(piece);
        if (token != null) {
          ret.push(token);
          continue;
        }
        ret.push(...(bytePairEncode(piece, this.table) as number[]));
      }
      if (nextSpecial == null) break;
      ret.push(self.specialTokens[nextSpecial[0]] as number);
      start = nextSpecial.index + nextSpecial[0].length;
    }
    return ret;
  }

  // js-tiktoken 1.0.21's Tiktoken.decode with the table lookups.
  override decode(tokens: number[]): string {
    const self = this as unknown as TiktokenInternals;
    const res: Uint8Array[] = [];
    let length = 0;
    for (const token of tokens) {
      const bytes = this.table.bytesOf(token) ?? self.inverseSpecialTokens[token];
      if (bytes != null) {
        res.push(bytes);
        length += bytes.length;
      }
    }
    const merged = new Uint8Array(length);
    let i = 0;
    for (const bytes of res) {
      merged.set(bytes, i);
      i += bytes.length;
    }
    return self.textDecoder.decode(merged);
  }
}
