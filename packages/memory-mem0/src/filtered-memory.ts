// Port of continuum/memory/providers/filtered_memory.py: a `pre_store_filter` that runs BEFORE the
// write, inside mem0, so a rejected fact is never inserted (nothing to delete, no visibility race).
//
// The seam (plan/spikes/SPIKE-mem0.md): mem0ai 3.3.1 funnels `add(infer=false)` through
// `createMemory` and `update()` through `updateMemory`, but `add(infer=true)` embeds every extracted
// fact with `embedder.embedBatch(texts, "add")` and batch-inserts the rows itself. So the gate also
// wraps the instance's embedder: a rejected fact gets no embedding, and mem0 skips its record.
//
// Python kept the active filter on the Memory instance behind a lock, because mem0's thread pool drops
// ContextVars. mem0-TS is plain async/await, so the scope is a ContextVar (AsyncLocalStorage): two
// concurrent writes on one instance each see only their own filter, and no lock is needed.
import { ContextVar, getLogger } from "@shyftlabs/continuum-core";
import type { PreStoreFilter } from "@shyftlabs/continuum-memory";

export type { PreStoreFilter };

const logger = getLogger("continuum.memory.providers.filtered_memory");

/** The filter scoped onto one memory instance for one write, and what it suppressed. */
export interface ActivePreStoreFilter {
  readonly memory: object;
  readonly filter: PreStoreFilter;
  readonly suppressed: string[];
  /** Decisions per text, so a fact offered twice (createMemory, then its embedding) is asked once. */
  readonly decisions: Map<string, Promise<boolean>>;
}

const activeFilter = new ContextVar<ActivePreStoreFilter | null>(
  "continuum_active_pre_store_filter",
  { default: null },
);

/** mem0's private write methods are not shaped the way the gate expects. */
export class Mem0SeamError extends Error {
  static {
    Mem0SeamError.prototype.name = "Mem0SeamError";
  }
}

/** The mem0-TS methods the gate overrides, and the parameters it reads from each. */
export const _EXPECTED: Readonly<Record<string, readonly string[]>> = {
  createMemory: ["data"],
  updateMemory: ["memoryId", "data"],
};

/** Parameter names of a function, read from its source (TS has no `inspect.signature`). */
function parameterNames(fn: (...args: never[]) => unknown): string[] {
  const head = /^[^(]*\(([^)]*)\)/.exec(Function.prototype.toString.call(fn))?.[1] ?? "";
  return head
    .split(",")
    .map((p) =>
      p
        .replace(/=[\s\S]*$/, "")
        .replace(/^\.\.\./, "")
        .trim(),
    )
    .filter((p) => p.length > 0);
}

/**
 * Fail loudly if the methods the gate overrides have moved or changed. What it protects against is
 * not a crash: an upstream rename would leave the gate defining methods nothing calls, so every
 * write would proceed unfiltered while the configuration still claimed a filter.
 * @throws Mem0SeamError when a method is missing or no longer takes a parameter the gate reads.
 */
export function assertMem0SeamIntact(cls: abstract new (...args: never[]) => unknown): void {
  const proto = cls.prototype as Record<string, unknown>;
  for (const [name, required] of Object.entries(_EXPECTED)) {
    const method = proto[name];
    if (typeof method !== "function") {
      throw new Mem0SeamError(
        `mem0's ${cls.name}.${name} is missing, so pre_store_filter cannot ` +
          "gate writes before they happen. Pin mem0 to a version that has it, " +
          "or drop the filter rather than run with one that does nothing.",
      );
    }
    const params = parameterNames(method as (...args: never[]) => unknown);
    const missing = required.filter((p) => !params.includes(p));
    if (missing.length > 0) {
      throw new Mem0SeamError(
        `mem0's ${cls.name}.${name} no longer takes ${missing.join(", ")} ` +
          `(now: ${params.join(", ")}). The pre_store_filter gate reads that ` +
          "argument to decide whether to write; it cannot be trusted as-is.",
      );
    }
  }
}

/**
 * Make `filter` the active gate on `memory` while `fn` runs. `fn` receives the list that suppressed
 * fact texts are appended to, so the caller can tell what was withheld: mem0 still lists a fact
 * `createMemory` refused (with a null id) in its result. No filter means no scope and no gate.
 */
export function usePreStoreFilter<R>(
  memory: object,
  filter: PreStoreFilter | null | undefined,
  fn: (suppressed: string[]) => R,
): R {
  const suppressed: string[] = [];
  if (!filter) return fn(suppressed);
  return activeFilter.run({ memory, filter, suppressed, decisions: new Map() }, () =>
    fn(suppressed),
  );
}

/** The filter active on `memory` in the current async context, or null. */
export function activePreStoreFilter(memory: object): ActivePreStoreFilter | null {
  const active = activeFilter.get();
  return active && active.memory === memory ? active : null;
}

async function decide(active: ActivePreStoreFilter, data: string): Promise<boolean> {
  let kept: string[] | null | undefined;
  try {
    kept = await active.filter([data]);
  } catch (e) {
    // Fail closed. A filter that threw has said nothing about this fact, and keeping it would
    // lose the guarantee the filter was added to provide.
    logger.error(
      "pre_store_filter raised (%s: %s) — the fact was NOT written, since " +
        "nothing is known about its contents",
      e instanceof Error ? e.name : typeof e,
      e instanceof Error ? e.message : e,
    );
    active.suppressed.push(data);
    return false;
  }
  // Membership, not truthiness: a filter is a gate, not a transformer. A returned-but-rewritten
  // string would otherwise store text the caller never approved while appearing to have passed.
  if ((kept ?? []).some((k) => k === data)) return true;
  // Text is deliberately not logged: it is what the filter exists to keep out of a persistent
  // store, and a log is usually the less guarded of the two.
  logger.info("🚫 pre_store_filter suppressed a fact before the write");
  active.suppressed.push(data);
  return false;
}

/** Ask the filter active on `memory` about one fact. No filter means no gate. */
export function _allowed(memory: object, data: string): Promise<boolean> {
  const active = activePreStoreFilter(memory);
  if (!active) return Promise.resolve(true);
  let decision = active.decisions.get(data);
  if (!decision) {
    decision = decide(active, data);
    active.decisions.set(data, decision);
  }
  return decision;
}

/**
 * Whether an "add" embedding of `text` is a fact the filter must see. mem0ai also embeds the entity
 * names of accepted facts with action "add", after the facts; Python's filter never sees those. The
 * facts come first (createMemory, or the first embedBatch), so once a decision exists a text with
 * none is an entity and passes.
 */
function isFact(memory: object, text: string): boolean {
  const active = activePreStoreFilter(memory);
  return active != null && (active.decisions.size === 0 || active.decisions.has(text));
}

/** The embedder calls mem0 makes; `action` is "add", "update" or "search". */
interface Embedder {
  embed(text: string, action?: string): Promise<number[]>;
  embedBatch(texts: string[], action?: string): Promise<number[][]>;
}

const SUPPRESSED = "pre_store_filter suppressed a fact";

/** The embedder with the gate in front of every "add" embedding (mem0's infer=true write path). */
function gateEmbedder(memory: object, inner: Embedder): Embedder {
  const gated = Object.create(inner) as Embedder;
  gated.embed = async (text, action) => {
    if (action === "add" && isFact(memory, text) && !(await _allowed(memory, text))) {
      throw new Error(SUPPRESSED);
    }
    return inner.embed(text, action);
  };
  gated.embedBatch = async (texts, action) => {
    if (action === "add" && texts.some((t) => isFact(memory, t))) {
      // Ask about every text (each lands in `suppressed` when rejected), then make mem0 fall back
      // to per-text embedding, where a rejected text throws and its record is skipped.
      const facts = texts.filter((t) => isFact(memory, t));
      const verdicts = await Promise.all(facts.map((t) => _allowed(memory, t)));
      if (verdicts.includes(false)) throw new Error(SUPPRESSED);
    }
    return inner.embedBatch(texts, action);
  };
  return gated;
}

// biome-ignore lint/suspicious/noExplicitAny: a mixin base must accept any constructor (TS rule).
type Constructor = new (...args: any[]) => object;

/** A memory class with the gate in front of its writes. */
export type FilteredMemoryClass<B extends Constructor> = B;

/**
 * The gate as a mixin over mem0's `Memory`. A mixin rather than a direct subclass so it can be tested
 * against a stub base: `Memory`'s constructor builds a live vector store, an embedder and an LLM, none
 * of which a unit test needs to decide whether one string is allowed through.
 */
export function filteredMemory<B extends Constructor>(Base: B): FilteredMemoryClass<B> {
  // mem0-TS declares these methods TS-private; the gate reaches them through this view.
  type Writes = {
    createMemory(data: string, existingEmbeddings: unknown, metadata?: unknown): Promise<unknown>;
    updateMemory(
      memoryId: unknown,
      data: string | null | undefined,
      existingEmbeddings: unknown,
      metadata?: unknown,
    ): Promise<unknown>;
  };
  const base = Base.prototype as Writes;
  class FilteredMemory extends Base {
    // biome-ignore lint/suspicious/noExplicitAny: forwards mem0's constructor arguments unchanged.
    constructor(...args: any[]) {
      super(...args);
      // An accessor, so the embedder mem0 assigns again in reset() is gated too.
      let embedder = (this as { embedder?: Embedder }).embedder;
      if (embedder) embedder = gateEmbedder(this, embedder);
      Object.defineProperty(this, "embedder", {
        configurable: true,
        get: () => embedder,
        set: (value: Embedder) => {
          embedder = value ? gateEmbedder(this, value) : value;
        },
      });
    }

    async createMemory(data: string, existingEmbeddings: unknown, metadata?: unknown) {
      if (!(await _allowed(this, data))) return null;
      return base.createMemory.call(this, data, existingEmbeddings, metadata);
    }

    // Gated too: without this a rejected fact arrives by overwriting a row that already exists.
    async updateMemory(
      memoryId: unknown,
      data: string | null | undefined,
      existingEmbeddings: unknown,
      metadata?: unknown,
    ) {
      if (typeof data === "string" && !(await _allowed(this, data))) return null;
      return base.updateMemory.call(this, memoryId, data, existingEmbeddings, metadata);
    }
  }
  Object.defineProperty(FilteredMemory, "name", { value: "GatedMemory" });
  return FilteredMemory;
}

/**
 * `Memory` with the gate mixed in, checked against the given mem0 class. Construct it with `new`:
 * mem0-TS's `Memory.fromConfig()` returns a plain `Memory`, which would drop the gate.
 * @throws Mem0SeamError when the seam the gate overrides has changed.
 */
export function buildFilteredMemoryClass<B extends Constructor>(Memory: B): FilteredMemoryClass<B> {
  assertMem0SeamIntact(Memory);
  return filteredMemory(Memory);
}
