// TS-only: the collector's latency and token-usage histories, with a compact form for the entries
// whose record object nobody else holds: `recordLatency` (returns nothing) and the agent runner's
// token usage. Such an entry is a slot number in the list plus a row in preallocated columns, so a
// long-lived process does not allocate a LatencyMetric, a TokenUsageMetric and a Date per run.
// Stats read the columns directly. The first read of the list itself (`collector._latencies`)
// builds the record objects in place, from the same values the eager path would have used, and
// from then on the list holds only objects, as before: what any caller sees is unchanged.
import { estimateTokenCost, LatencyMetric, TokenUsageMetric } from "./types.js";

/**
 * Most entries kept per list (latencies, token usage, errors, each custom metric); older ones are
 * dropped. Deviation from Python, whose lists grow without bound: the runner records into the
 * global collector on every run and nothing resets it, so a long-lived process leaked about
 * 330 bytes per run. Stats and reports cover the most recent entries.
 */
export const METRICS_HISTORY_LIMIT = 1000;

/** Append `item`, dropping the oldest entries past {@link METRICS_HISTORY_LIMIT}. */
export function append<T>(list: T[], item: T): void {
  if (list.push(item) > METRICS_HISTORY_LIMIT) list.splice(0, list.length - METRICS_HISTORY_LIMIT);
}

/**
 * A history list whose entries are record objects or, until the list is first read, compact slots.
 * Slots are FIFO, like the list, so at most METRICS_HISTORY_LIMIT are live and a ring of that size
 * holds them.
 */
abstract class History<T> {
  /** Records, or slot numbers while the list has not been read. */
  items: (T | number)[] = [];
  /** True once the list has been handed out: from then on it holds only objects. */
  escaped = false;
  private next = 0;

  /** Claim the next column slot (the ring wraps with the list's own cap). */
  protected slot(): number {
    const s = this.next;
    this.next = (s + 1) % METRICS_HISTORY_LIMIT;
    return s;
  }

  /** Whether `item` is a compact slot (never after the list was handed out). */
  isSlot(item: T | number): item is number {
    return !this.escaped && typeof item === "number";
  }

  protected abstract build(slot: number): T;

  /** Replace the list (assignment to the public field): it holds only objects from now on. */
  replace(list: T[]): void {
    this.items = list;
    this.escaped = true;
  }

  /** The list as record objects (built in place on the first call); hands it out for good. */
  list(): T[] {
    if (!this.escaped) {
      const items = this.items;
      for (let i = 0; i < items.length; i++) {
        const it = items[i] as T | number;
        if (typeof it === "number") items[i] = this.build(it);
      }
      this.escaped = true;
    }
    return this.items as T[];
  }
}

/** Latency history: compact entries are `recordLatency` calls. */
export class LatencyHistory extends History<LatencyMetric> {
  // Columns, allocated at full size on the first compact entry (no growth afterwards).
  private names: string[] = [];
  private durations: Float64Array | null = null;
  private metadata: Record<string, unknown>[] = [];

  /** What `recordLatency` stores: `new LatencyMetric(name, 0, 0, durationMs, metadata)`. */
  addCompact(name: string, durationMs: number, metadata: Record<string, unknown>): void {
    // Only a real number fits the column (null/undefined mean "never stopped" on the object).
    if (this.escaped || typeof durationMs !== "number") {
      append(this.items, new LatencyMetric(name, 0, 0, durationMs, metadata));
      return;
    }
    if (!this.durations) {
      this.durations = new Float64Array(METRICS_HISTORY_LIMIT);
      this.names = new Array<string>(METRICS_HISTORY_LIMIT).fill("");
      this.metadata = new Array<Record<string, unknown>>(METRICS_HISTORY_LIMIT).fill({});
    }
    const s = this.slot();
    this.names[s] = name;
    this.durations[s] = durationMs;
    this.metadata[s] = metadata;
    append(this.items, s);
  }

  protected build(s: number): LatencyMetric {
    const durations = this.durations as Float64Array;
    return new LatencyMetric(
      this.names[s] as string,
      0,
      0,
      durations[s] as number,
      this.metadata[s] as Record<string, unknown>,
    );
  }

  /** Name of the entry `item`. */
  nameOf(item: LatencyMetric | number): string {
    return this.isSlot(item) ? (this.names[item] as string) : item.name;
  }

  /** Duration of the entry `item` (null when the metric was never stopped). */
  durationOf(item: LatencyMetric | number): number | null {
    return this.isSlot(item)
      ? ((this.durations as Float64Array)[item] as number)
      : item.duration_ms;
  }
}

/** Token-usage history: compact entries are the runner's per-run usage (`_addTokenUsage`). */
export class TokenHistory extends History<TokenUsageMetric> {
  private names: string[] = [];
  private models: (string | null)[] = [];
  private numbers: Float64Array | null = null; // prompt, completion, total, timestamp ms per slot

  /** What `trackTokens` would store, without returning the record. */
  addCompact(
    name: string,
    prompt: number,
    completion: number,
    total: number,
    model: string | null,
  ): void {
    const timestamp = Date.now();
    const fits =
      typeof prompt === "number" &&
      typeof completion === "number" &&
      typeof total === "number" &&
      (model === null || typeof model === "string");
    if (this.escaped || !fits) {
      append(
        this.items,
        new TokenUsageMetric(name, {
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: total,
          model,
          timestamp: new Date(timestamp),
        }),
      );
      return;
    }
    if (!this.numbers) {
      this.numbers = new Float64Array(METRICS_HISTORY_LIMIT * 4);
      this.names = new Array<string>(METRICS_HISTORY_LIMIT).fill("");
      this.models = new Array<string | null>(METRICS_HISTORY_LIMIT).fill(null);
    }
    const s = this.slot();
    this.names[s] = name;
    this.models[s] = model;
    this.numbers[s * 4] = prompt;
    this.numbers[s * 4 + 1] = completion;
    this.numbers[s * 4 + 2] = total;
    this.numbers[s * 4 + 3] = timestamp;
    append(this.items, s);
  }

  protected build(s: number): TokenUsageMetric {
    const n = this.numbers as Float64Array;
    return new TokenUsageMetric(this.names[s] as string, {
      prompt_tokens: n[s * 4] as number,
      completion_tokens: n[s * 4 + 1] as number,
      total_tokens: n[s * 4 + 2] as number,
      model: this.models[s] as string | null,
      timestamp: new Date(n[s * 4 + 3] as number),
    });
  }

  // Field readers for an entry, compact or object (stats read one field at a time, like the
  // object path, so `costEstimate` is computed, and may warn, exactly as often as before).
  nameOf(item: TokenUsageMetric | number): string {
    return this.isSlot(item) ? (this.names[item] as string) : item.name;
  }

  modelOf(item: TokenUsageMetric | number): string | null {
    return this.isSlot(item) ? (this.models[item] as string | null) : item.model;
  }

  promptOf(item: TokenUsageMetric | number): number {
    return this.isSlot(item)
      ? ((this.numbers as Float64Array)[item * 4] as number)
      : item.prompt_tokens;
  }

  completionOf(item: TokenUsageMetric | number): number {
    return this.isSlot(item)
      ? ((this.numbers as Float64Array)[item * 4 + 1] as number)
      : item.completion_tokens;
  }

  totalOf(item: TokenUsageMetric | number): number {
    return this.isSlot(item)
      ? ((this.numbers as Float64Array)[item * 4 + 2] as number)
      : item.total_tokens;
  }

  costOf(item: TokenUsageMetric | number): number | null {
    return this.isSlot(item)
      ? estimateTokenCost(this.modelOf(item), this.promptOf(item), this.completionOf(item))
      : item.costEstimate;
  }
}
