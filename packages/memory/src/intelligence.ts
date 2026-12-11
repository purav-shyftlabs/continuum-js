// Port of continuum/memory/intelligence.py: MemoryClient with importance scoring, time-weighted
// decay, entity memory and a structured cross-session user profile, layered on add() and search().
// The three LLM prompts are byte-identical to Python (conformance/fixtures/memory/intelligence).
import {
  getLogger,
  isPlainObject,
  locateContainer,
  logContent,
  logId,
  PyDateTime,
  pyIsoNow,
  pyJsonDumps,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import type { MemoryMessages, PreStoreFilter } from "./base.js";
import {
  MemoryClient,
  type MemoryClientAddOptions,
  type MemoryClientOptions,
  type MemoryClientSearchOptions,
} from "./client.js";
import {
  entityPrompt,
  IntelligenceConfig,
  type IntelligenceLlm,
  importancePrompt,
  LABEL_MAP,
  LABEL_RES,
  PROFILE_KEYS,
  profilePrompt,
} from "./intelligence-config.js";
import { extractJson } from "./intelligence-json.js";
import { mergeProfile, profileSummary } from "./intelligence-profile.js";
import { attributeError, get, pyFloat, pyGreater, pyIter, pyUpdate } from "./intelligence-py.js";
import { truthy } from "./truthy.js";
import {
  type MemoryAddResult,
  type MemoryEntry,
  MemoryMetadata,
  type MemorySearchResult,
} from "./types.js";

const logger = getLogger("continuum.memory.intelligence");

const DAY_MS = 86_400_000;

/** Test seams: the pause before the profile call (Python `asyncio.sleep(1.5)`). */
export const internals: { sleep: (ms: number) => Promise<void> } = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Constructor options of {@link IntelligentMemoryClient}. */
export interface IntelligentMemoryClientOptions extends MemoryClientOptions {
  intelligenceConfig?: IntelligenceConfig | null;
}

/**
 * MemoryClient with importance scoring, entity memory, time decay, and user profiles.
 *
 * Drop-in replacement for MemoryClient. All existing methods work identically; the intelligence
 * features are transparent additions.
 */
export class IntelligentMemoryClient extends MemoryClient {
  protected _intel: IntelligenceConfig;

  constructor(options: IntelligentMemoryClientOptions = {}) {
    super(options);
    this._intel = options.intelligenceConfig ?? new IntelligenceConfig();
  }

  /** Like the constructor, but first loads the mem0 provider package when it is installed. */
  static override async create(
    options: IntelligentMemoryClientOptions = {},
  ): Promise<IntelligentMemoryClient> {
    await MemoryClient.create({ ...options, autoInitialize: false }); // registers mem0
    return new IntelligentMemoryClient(options);
  }

  /**
   * Store memories with importance score, entity extraction, and profile update.
   *
   * The importance score is merged into metadata before the base add() so it is stored alongside
   * the memory text. Entity memories and user profile updates are stored as separate tagged
   * entries. Every base option is forwarded, the access-control ones in particular.
   */
  override async add(
    messages: MemoryMessages,
    options: MemoryClientAddOptions = {},
  ): Promise<MemoryAddResult> {
    const llm = this._getLlm();
    const text = IntelligentMemoryClient._toText(messages);
    const { metadata, userId, preStoreFilter = null } = options;
    const baseMeta = metadata instanceof MemoryMetadata ? metadata.toDict() : (metadata ?? {});
    const enrichedMeta: Record<string, unknown> = { ...baseMeta, stored_at: pyIsoNow() };

    // 1. Importance scoring
    if (this._intel.enable_scoring && llm) {
      const importance = await this._scoreImportance(text, llm);
      if (importance === null) {
        // Stored without a score rather than a made-up 0.5: re-ranking and pruning read a
        // missing score as 0.5 anyway.
        logger.warning("Importance scoring gave no label; storing the memory unscored");
      } else {
        enrichedMeta.importance = importance;
      }
    }

    // 2. Base store. The filter is forwarded, not applied here: the gate lives in the provider.
    const result = await super.add(messages, { ...options, metadata: enrichedMeta });

    // 3. Entity extraction and 4. user profile update are writes of their own: both take the filter.
    if (this._intel.enable_entity_memory && truthy(userId) && llm) {
      await this._extractAndStoreEntities(text, userId as string, llm, preStoreFilter);
    }
    if (this._intel.enable_user_profiles && truthy(userId) && llm) {
      await this._updateUserProfile(userId as string, text, llm, preStoreFilter);
    }
    return result;
  }

  /**
   * Search memories and re-rank by blending semantic similarity, importance, and time decay:
   * `final_score = semantic × 0.6 + importance × 0.3 + decay × 0.1`.
   */
  override async search(
    query: string,
    options: MemoryClientSearchOptions = {},
  ): Promise<MemorySearchResult> {
    const result = await super.search(query, options);
    return this._intel.enable_scoring || this._intel.enable_decay ? this._rerank(result) : result;
  }

  /**
   * Search entity memories for a user: entities (people, orgs, products) matching the query, as
   * records with name, type, score, memory and the extra attributes stored in metadata.
   */
  async searchEntities(
    query: string,
    options: { userId: string; limit?: number },
  ): Promise<Record<string, unknown>[]> {
    const limit = options.limit ?? 5;
    // Fetch more than needed so we can filter to entity-tagged entries only.
    const results = await super.search(query, { userId: options.userId, limit: limit * 4 });
    const entities = results.results.filter((e) => e.metadata.memory_type === "entity");
    const hidden = ["memory_type", "entity_name", "entity_type", "importance", "stored_at"];
    return entities.slice(0, limit).map((e) => ({
      name: get(e.metadata, "entity_name", ""),
      type: get(e.metadata, "entity_type", ""),
      score: e.score,
      memory: e.memory,
      ...Object.fromEntries(Object.entries(e.metadata).filter(([k]) => !hidden.includes(k))),
    }));
  }

  /**
   * The structured user knowledge profile (preferences, employer, expertise_level,
   * communication_style, last_topics), or null if no profile exists yet.
   */
  async getUserProfile(userId: string): Promise<Record<string, unknown> | null> {
    const results = await super.search("user profile preferences expertise employer", {
      userId,
      limit: 10,
    });
    const entries = results.results.filter((e) => e.metadata.memory_type === "user_profile");
    if (entries.length === 0) return null;
    // The most recently stored entry; Python's max() keeps the first of equal keys.
    const storedAt = (e: MemoryEntry) => get(e.metadata, "stored_at", "");
    const latest = entries.reduce((best, e) => (pyGreater(storedAt(e), storedAt(best)) ? e : best));
    // The JSON lives in metadata: mem0 rewrites the memory text through fact extraction.
    const profileJson = latest.metadata.profile_json;
    if (truthy(profileJson) && typeof profileJson === "string") {
      try {
        return JSON.parse(profileJson);
      } catch {
        // unreadable profile: none
      }
    }
    return null;
  }

  /**
   * Delete memories whose relevance (importance + decay) falls below `threshold` (default
   * `prune_threshold`). Entity memories and user profile entries are never pruned. Returns the
   * number deleted.
   */
  async prune(options: { userId: string; threshold?: number | null }): Promise<number> {
    const cutoff = options.threshold ?? this._intel.prune_threshold;
    const entries = await this.getAll({ userId: options.userId });
    const now = new Date();
    let pruned = 0;
    for (const entry of entries) {
      const mtype = entry.metadata.memory_type;
      if (mtype === "entity" || mtype === "user_profile") continue;
      const importance = pyFloat(get(entry.metadata, "importance", 0.5));
      const decay = this._timeDecay(entry, now);
      if (importance + decay < cutoff) {
        try {
          await this.delete(entry.id);
          pruned += 1;
          logger.debug(
            "IntelligentMemoryClient: pruned memory '%s' (importance=%s, decay=%s)",
            logId(entry.id),
            importance,
            decay,
          );
        } catch (e) {
          logger.warning("Failed to prune memory '%s': %s", logId(entry.id), e);
        }
      }
    }
    logger.info(
      "IntelligentMemoryClient: pruned %s memories for user '%s'",
      pruned,
      logId(options.userId),
    );
    return pruned;
  }

  /** Re-rank search results by blending semantic similarity, importance, and decay (stable). */
  _rerank(result: MemorySearchResult): MemorySearchResult {
    const now = new Date();
    const w = this._intel;
    for (const entry of result.results) {
      const sem = entry.score ?? 0.5;
      const importance = pyFloat(get(entry.metadata, "importance", 0.5));
      const decay = w.enable_decay ? this._timeDecay(entry, now) : 0;
      entry.score =
        sem * w.semantic_weight + importance * w.importance_weight + decay * w.decay_weight;
    }
    result.results.sort((a, b) => (b.score || 0) - (a.score || 0));
    return result;
  }

  /** Recency modifier: < 1 day → +0.3, < 7 days → +0.1, < 90 days → 0, otherwise −0.2. */
  _timeDecay(entry: MemoryEntry, now: Date): number {
    const stored = entry.metadata.stored_at;
    const raw = truthy(stored) ? stored : entry.createdAt;
    if (!truthy(raw)) return 0;
    let at: Date;
    try {
      if (typeof raw === "string") at = PyDateTime.fromisoformat(raw).toDate();
      else if (raw instanceof Date) at = raw;
      else return 0;
    } catch {
      return 0;
    }
    // timedelta.days floors toward −∞, as Math.floor does.
    const ageDays = Math.floor((now.getTime() - at.getTime()) / DAY_MS);
    if (Number.isNaN(ageDays)) return 0;
    if (ageDays < 1) return 0.3;
    if (ageDays < 7) return 0.1;
    return ageDays < 90 ? 0 : -0.2;
  }

  // One LLM call; the max_tokens override falls back to the normal LLM default.
  private async _ask(llm: IntelligenceLlm, prompt: string, maxTokens: number | null) {
    const config = new LLMConfig({
      model: this._intel.intelligence_model || this._getDefaultModel(),
      temperature: this._intel.intelligence_temperature,
      maxTokens: maxTokens ?? settings.defaultLlmMaxTokens,
    });
    const response = await llm.chat([{ role: "user", content: prompt }], {
      config,
      autoSession: false,
    });
    return response.content;
  }

  /**
   * LLM call assigning an importance score in 0.0–1.0. Null when there is no score: the call
   * failed, or the reply does not name exactly one label as a whole word.
   */
  async _scoreImportance(text: string, llm: IntelligenceLlm): Promise<number | null> {
    const prompt = importancePrompt(text);
    try {
      const reply = (
        (await this._ask(llm, prompt, this._intel.importance_max_tokens)) || ""
      ).toLowerCase();
      const named = LABEL_RES.filter(([, re]) => re.test(reply)).map(([k]) => k);
      return named.length === 1 ? (LABEL_MAP[named[0] as string] as number) : null;
    } catch (e) {
      logger.debug("Importance scoring failed: %s", e);
      return null;
    }
  }

  /**
   * Extract named entities from text and store each as a memory tagged `memory_type="entity"`,
   * with entity_name, entity_type, the extracted attributes and importance 0.8.
   */
  async _extractAndStoreEntities(
    text: string,
    userId: string,
    llm: IntelligenceLlm,
    preStoreFilter: PreStoreFilter | null = null,
  ): Promise<void> {
    const prompt = entityPrompt(text);
    let entities: unknown;
    try {
      const content = await this._ask(llm, prompt, this._intel.entity_max_tokens);
      const data = IntelligentMemoryClient._extractJson(content || '{"entities": []}');
      entities = isPlainObject(data) ? get(data, "entities", []) : [];
    } catch (e) {
      logger.debug("Entity extraction failed: %s", e);
      return;
    }

    // Outside the try, as in Python: a malformed entity raises out of add().
    for (const entity of pyIter(entities)) {
      if (!isPlainObject(entity)) throw attributeError(entity, "get");
      const rawName = get(entity, "name", "");
      if (typeof rawName !== "string") throw attributeError(rawName, "strip");
      const name = pyStrip(rawName);
      const etype = get(entity, "type", "unknown");
      const attrs = get(entity, "attributes", {});
      if (!name) continue;

      // A readable memory string for vector search.
      if (truthy(attrs) && !isPlainObject(attrs)) throw attributeError(attrs, "items");
      const attrStr = truthy(attrs)
        ? Object.entries(attrs as Record<string, unknown>)
            .map(([k, v]) => `${k}: ${pyStr(v)}`)
            .join(", ")
        : "";
      let memoryText = `Entity: ${name} (${pyStr(etype)})`;
      if (attrStr) memoryText += ` — ${attrStr}`;

      const entityMeta = pyUpdate(
        {
          memory_type: "entity",
          entity_name: name,
          entity_type: etype,
          importance: 0.8,
          stored_at: pyIsoNow(),
        },
        attrs,
      );

      if (!(await IntelligentMemoryClient._passesFilter(preStoreFilter, memoryText, "entity"))) {
        continue;
      }
      try {
        await super.add(memoryText, { userId, metadata: entityMeta, preStoreFilter });
      } catch (e) {
        logger.debug("Failed to store entity '%s': %s", name, e);
      }
    }
  }

  /**
   * Extract user facts from conversation text and merge them into the user profile, a JSON
   * document stored as a tagged memory entry (`metadata.profile_json`, written with infer=false).
   */
  async _updateUserProfile(
    userId: string,
    text: string,
    llm: IntelligenceLlm,
    preStoreFilter: PreStoreFilter | null = null,
  ): Promise<void> {
    const existing = await this.getUserProfile(userId);
    const existingStr = truthy(existing) ? pyJsonDumps(existing) : "{}";
    const prompt = profilePrompt(text, existingStr);
    let delta: [string, unknown][];
    try {
      await internals.sleep(1500); // pause to avoid rate-limiting after the scoring + entity calls
      const raw = (await this._ask(llm, prompt, this._intel.profile_max_tokens)) || "";
      if (!raw) {
        logger.debug("User profile update: LLM returned empty response, skipping");
        return;
      }
      logger.debug("User profile raw response: %s", logContent(raw));
      const parsed = IntelligentMemoryClient._extractJson(raw);
      // Only a dict, and only the documented keys: the filter sees the summary built from them,
      // never profile_json, so a key the summary does not render would be stored unchecked.
      delta = isPlainObject(parsed)
        ? Object.entries(parsed).filter(([k]) => PROFILE_KEYS.has(k))
        : [];
    } catch (e) {
      logger.debug("User profile update failed: %s", e);
      return;
    }
    if (delta.length === 0) {
      logger.debug("User profile update: no new facts found, skipping store");
      return;
    }

    const updated = mergeProfile(existing, delta);

    const profileMeta = {
      memory_type: "user_profile",
      importance: 1.0,
      stored_at: pyIsoNow(),
      // metadata survives mem0's fact extraction; the memory text does not.
      profile_json: pyJsonDumps(updated),
    };
    const summary = profileSummary(updated);

    if (!(await IntelligentMemoryClient._passesFilter(preStoreFilter, summary, "user profile"))) {
      return;
    }
    try {
      // infer=false stores the summary verbatim with our metadata (mem0 would dedupe the facts).
      await super.add([{ role: "user", content: summary }], {
        userId,
        metadata: profileMeta,
        infer: false,
        preStoreFilter,
      });
      logger.debug("User profile updated for '%s'", logId(userId));
    } catch (e) {
      logger.debug("Failed to store user profile for '%s': %s", logId(userId), e);
    }
  }

  /**
   * Check text this class is about to write against `preStoreFilter`, with the provider gate's
   * rules: the fact is offered alone and membership decides (a rewrite is a rejection), and a
   * filter that throws rejects.
   */
  static async _passesFilter(
    preStoreFilter: PreStoreFilter | null,
    fact: string,
    kind: string,
  ): Promise<boolean> {
    if (preStoreFilter == null) return true;
    let allowed: boolean;
    try {
      allowed = [...(await preStoreFilter([fact]))].includes(fact);
    } catch (e) {
      const err = e as Error;
      logger.error(
        "pre_store_filter raised (%s: %s) — %s not written",
        err?.name,
        err?.message,
        kind,
      );
      return false;
    }
    if (!allowed) logger.info("pre_store_filter stopped the %s write", kind);
    return allowed;
  }

  /** The container's LLM client, or null when there is none. */
  _getLlm(): IntelligenceLlm | null {
    try {
      return (locateContainer().llmClient as IntelligenceLlm | null) ?? null;
    } catch {
      return null;
    }
  }

  _getDefaultModel(): string {
    return settings.defaultLlmModel;
  }

  /**
   * Extract and parse a JSON object or array from LLM response content (fences, bare JSON,
   * truncated JSON). @throws JsonDecodeError when no valid JSON can be recovered.
   */
  static _extractJson(content: string): unknown {
    return extractJson(content);
  }

  /**
   * Messages as one text: a string as is; in a list, strings and the `content` of objects, joined
   * by newlines. Non-string content is skipped (Python raises TypeError from the join).
   */
  static _toText(messages: MemoryMessages): string {
    if (typeof messages === "string") return messages;
    const parts: string[] = [];
    for (const m of messages as unknown[]) {
      if (typeof m === "string") parts.push(m);
      else if (isPlainObject(m)) {
        const content = get(m, "content", "");
        if (typeof content === "string") parts.push(content);
      }
    }
    return parts.join("\n");
  }
}
