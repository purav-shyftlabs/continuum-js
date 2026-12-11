// Port of continuum/memory/types.py: memory data models and the provenance metadata keys.
// Fields are camelCase; toDict() and the mem0 converters keep Python's snake_case wire keys.
import { isPlainObject, pyIsoformat } from "@shyftlabs/continuum-core";
import { truthy } from "./truthy.js";

/**
 * Metadata key carrying a row's provenance labels (security finding F6): the taint labels of the
 * run that wrote the memory, stored as a sorted `string[]` so the stamp is byte-stable.
 */
export const PROVENANCE_LABELS_KEY = "_data_labels";

/**
 * Metadata key recording that a person reviewed a tainted row (finding F6), written by
 * `MemoryClient.markReviewed` in place of {@link PROVENANCE_LABELS_KEY} as `{by, at, cleared}`.
 */
export const REVIEWED_KEY = "_reviewed";

/** A datetime field: a Date, or the Python isoformat string of a datetime mem0 returned as text. */
export type DateLike = Date | string | null;

// ISO 8601 as pydantic accepts it from mem0: date, optional time, fraction and offset.
const ISO =
  /^(\d{4}-\d{2}-\d{2})(?:[Tt _](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6})\d*)?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/**
 * Pydantic coerces an ISO string into a datetime, and `isoformat()` prints it back normalised. JS
 * Dates drop the offset, so the normalised text is kept instead: seconds always present, the
 * fraction as 6 digits unless zero, `Z` as `+00:00`, a naive time without offset.
 * shortcut: unix-timestamp numbers/strings stay as given; add them if a provider ever sends them.
 */
export function coerceDatetime(v: unknown): DateLike {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  const s = String(v);
  const m = ISO.exec(s);
  if (!m) return s;
  const [, date, hh = "00", mm = "00", ss = "00", frac = "", tz] = m;
  const micro = frac.padEnd(6, "0");
  let off = "";
  if (tz) {
    const t = tz.replace(":", "");
    off =
      /^[Zz]$/.test(t) || /^[+-]0+$/.test(t)
        ? "+00:00"
        : `${t.slice(0, 3)}:${t.slice(3, 5) || "00"}`;
  }
  return `${date}T${hh}:${mm}:${ss}${/^0*$/.test(micro) ? "" : `.${micro}`}${off}`;
}

/** `datetime.isoformat()`: a Date is printed as aware UTC, a coerced string as is. */
const iso = (d: Date | string): string => (d instanceof Date ? pyIsoformat(d.getTime() * 1000) : d);

/** Fields of {@link MemoryMetadata}. */
export interface MemoryMetadataInit {
  category?: string | null;
  tags?: string[];
  source?: string | null;
  confidence?: number | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  custom?: Record<string, unknown>;
}

/** Metadata for a memory entry. */
export class MemoryMetadata {
  category: string | null;
  tags: string[];
  source: string | null;
  confidence: number | null;
  createdAt: DateLike;
  updatedAt: DateLike;
  custom: Record<string, unknown>;

  constructor(init: MemoryMetadataInit = {}) {
    this.category = init.category ?? null;
    this.tags = init.tags ?? [];
    this.source = init.source ?? null;
    this.confidence = init.confidence ?? null;
    this.createdAt = coerceDatetime(init.createdAt);
    this.updatedAt = coerceDatetime(init.updatedAt);
    this.custom = init.custom ?? {};
  }

  /** Dictionary for mem0: set fields only, then the custom keys merged on top. */
  toDict(): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    if (truthy(this.category)) data.category = this.category;
    if (truthy(this.tags)) data.tags = this.tags;
    if (truthy(this.source)) data.source = this.source;
    if (this.confidence !== null) data.confidence = this.confidence;
    if (truthy(this.createdAt)) data.created_at = iso(this.createdAt as Date | string);
    if (truthy(this.updatedAt)) data.updated_at = iso(this.updatedAt as Date | string);
    return Object.assign(data, this.custom);
  }
}

/** Fields of {@link MemoryEntry}. */
export interface MemoryEntryInit {
  id: string;
  memory: string;
  hash?: string | null;
  userId?: string | null;
  agentId?: string | null;
  /** mem0's `run_id`. */
  conversationId?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  /** Relevance score from search. */
  score?: number | null;
}

/** `result[snake] ?? result[camel]`: mem0 Python returns snake_case keys, mem0-TS may use camelCase. */
const pick = (r: Record<string, unknown>, snake: string, camel: string): unknown =>
  r[snake] ?? r[camel];

/** A single memory entry. */
export class MemoryEntry {
  id: string;
  memory: string;
  hash: string | null;
  userId: string | null;
  agentId: string | null;
  conversationId: string | null;
  metadata: Record<string, unknown>;
  createdAt: DateLike;
  updatedAt: DateLike;
  score: number | null;

  constructor(init: MemoryEntryInit) {
    this.id = init.id;
    this.memory = init.memory;
    this.hash = init.hash ?? null;
    this.userId = init.userId ?? null;
    this.agentId = init.agentId ?? null;
    this.conversationId = init.conversationId ?? null;
    this.metadata = init.metadata ?? {};
    this.createdAt = coerceDatetime(init.createdAt);
    this.updatedAt = coerceDatetime(init.updatedAt);
    this.score = init.score ?? null;
  }

  /** Dictionary with snake_case keys; unset fields are left out. */
  toDict(): Record<string, unknown> {
    const data: Record<string, unknown> = { id: this.id, memory: this.memory };
    if (truthy(this.hash)) data.hash = this.hash;
    if (truthy(this.userId)) data.user_id = this.userId;
    if (truthy(this.agentId)) data.agent_id = this.agentId;
    if (truthy(this.conversationId)) data.conversation_id = this.conversationId;
    if (truthy(this.metadata)) data.metadata = this.metadata;
    if (truthy(this.createdAt)) data.created_at = iso(this.createdAt as Date | string);
    if (truthy(this.updatedAt)) data.updated_at = iso(this.updatedAt as Date | string);
    if (this.score !== null) data.score = this.score;
    return data;
  }

  /**
   * Build from one mem0 result row. `run_id` becomes `conversationId`, non-object metadata becomes
   * `{}`. Accepts snake_case (mem0 Python) and camelCase (mem0-TS) keys, preferring snake_case.
   */
  static fromMem0Result(result: Record<string, unknown>): MemoryEntry {
    // Python mem0 lifts `role`/`actor_id` out of the payload; mem0ai leaves them in metadata.
    const {
      role: _r,
      actor_id: _a,
      ...metadata
    } = isPlainObject(result.metadata) ? result.metadata : {};
    return new MemoryEntry({
      id: (result.id ?? "") as string,
      memory: (result.memory ?? "") as string,
      hash: result.hash as string | null | undefined,
      userId: pick(result, "user_id", "userId") as string | null | undefined,
      agentId: pick(result, "agent_id", "agentId") as string | null | undefined,
      conversationId: pick(result, "run_id", "runId") as string | null | undefined,
      metadata,
      createdAt: pick(result, "created_at", "createdAt") as string | null | undefined,
      updatedAt: pick(result, "updated_at", "updatedAt") as string | null | undefined,
      score: result.score as number | null | undefined,
    });
  }
}

/** Fields of {@link MemorySearchResult}. */
export interface MemorySearchResultInit {
  results: MemoryEntry[];
  query: string;
  limit: number;
  totalResults?: number | null;
}

/** Results from a memory search operation. */
export class MemorySearchResult {
  results: MemoryEntry[];
  query: string;
  limit: number;
  totalResults: number | null;

  constructor(init: MemorySearchResultInit) {
    this.results = init.results;
    this.query = init.query;
    this.limit = init.limit;
    this.totalResults = init.totalResults ?? null;
  }

  /** Build from a mem0 search response (`{results: [...]}`). */
  static fromMem0Response(
    response: Record<string, unknown>,
    query: string,
    limit: number,
  ): MemorySearchResult {
    const rows = (response.results ?? []) as Record<string, unknown>[];
    const results = rows.map((r) => MemoryEntry.fromMem0Result(r));
    return new MemorySearchResult({ results, query, limit, totalResults: results.length });
  }

  /**
   * Python's `model_dump()`: snake_case keys, every entry with all its fields (unset ones null).
   * Observability spans serialize the search output through this.
   */
  toDict(): Record<string, unknown> {
    const date = (d: DateLike): string | null => (d ? iso(d) : null);
    return {
      results: this.results.map((e) => ({
        id: e.id,
        memory: e.memory,
        hash: e.hash,
        user_id: e.userId,
        agent_id: e.agentId,
        conversation_id: e.conversationId,
        metadata: e.metadata,
        created_at: date(e.createdAt),
        updated_at: date(e.updatedAt),
        score: e.score,
      })),
      query: this.query,
      limit: this.limit,
      total_results: this.totalResults,
    };
  }

  /** Just the memory text of every result. */
  getMemoryStrings(): string[] {
    return this.results.map((e) => e.memory);
  }

  /** Top `k` results by score (missing score = 0), stable for equal scores like Python's sort. */
  getTopK(k: number): MemoryEntry[] {
    const sorted = this.results.toSorted((a, b) => (b.score ?? 0) - (a.score ?? 0));
    // Python slice semantics: a negative k drops that many from the end.
    return sorted.slice(0, k);
  }
}

/** Fields of {@link MemoryAddResult}. */
export interface MemoryAddResultInit {
  message: string;
  results?: Record<string, unknown>[];
  relations?: Record<string, unknown>[];
  suppressed?: string[];
}

/** Result from adding memories. */
export class MemoryAddResult {
  message: string;
  results: Record<string, unknown>[];
  relations: Record<string, unknown>[];
  /**
   * Facts a pre-store filter stopped before the write. They are NOT in the store, but mem0 still
   * lists them in `results`, so `results` alone would report a suppressed fact as stored.
   */
  suppressed: string[];

  constructor(init: MemoryAddResultInit) {
    this.message = init.message;
    this.results = init.results ?? [];
    this.relations = init.relations ?? [];
    this.suppressed = init.suppressed ?? [];
  }

  /** Build from a mem0 add response: a bare string becomes the message. */
  static fromMem0Response(response: Record<string, unknown> | string): MemoryAddResult {
    if (typeof response === "string") return new MemoryAddResult({ message: response });
    return new MemoryAddResult({
      message: (response.message ?? "Memory added successfully") as string,
      results: (response.results ?? []) as Record<string, unknown>[],
      relations: (response.relations ?? []) as Record<string, unknown>[],
    });
  }
}

/** Fields of {@link MemoryFilter}. */
export interface MemoryFilterInit {
  userId?: string | null;
  agentId?: string | null;
  conversationId?: string | null;
  category?: string | null;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

/** Filter criteria for memory operations. */
export class MemoryFilter {
  userId: string | null;
  agentId: string | null;
  conversationId: string | null;
  category: string | null;
  tags: string[];
  metadata: Record<string, unknown>;

  constructor(init: MemoryFilterInit = {}) {
    this.userId = init.userId ?? null;
    this.agentId = init.agentId ?? null;
    this.conversationId = init.conversationId ?? null;
    this.category = init.category ?? null;
    this.tags = init.tags ?? [];
    this.metadata = init.metadata ?? {};
  }

  /** mem0 filter dict: `conversationId` becomes `run_id`, metadata keys merged on top. */
  toMem0Filter(): Record<string, unknown> {
    const f: Record<string, unknown> = {};
    if (truthy(this.userId)) f.user_id = this.userId;
    if (truthy(this.agentId)) f.agent_id = this.agentId;
    if (truthy(this.conversationId)) f.run_id = this.conversationId;
    if (truthy(this.category)) f.category = this.category;
    if (truthy(this.tags)) f.tags = this.tags;
    return Object.assign(f, this.metadata);
  }
}
