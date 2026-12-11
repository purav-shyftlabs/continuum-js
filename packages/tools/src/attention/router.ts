// Ported from continuum/tools/tool_attention/router.py @ continuum 2.1.0.
// Tool-attention router: selects which tool schemas to expose each LLM turn.
import {
  compareCodePoints,
  getLogger,
  logContent,
  pySlice,
  pyStr,
} from "@shyftlabs/continuum-core";
import type { ToolAttentionConfig } from "./config.js";
import { type ToolLike, ToolSummaryRegistry } from "./registry.js";

const logger = getLogger("continuum.tools.tool_attention.router");

/**
 * `HANDOFF_TOOL_PREFIX` of `@shyftlabs/continuum-agent` (which depends on this package, so it cannot be
 * imported here); a test asserts the two stay equal.
 */
export const HANDOFF_TOOL_PREFIX = "handoff_to_";

/**
 * Tools always exposed. continuum_headroom_retrieve is Headroom's internal CCR tool: semantic
 * search can never rank it and the model must always be able to call it when a compression
 * marker is present.
 */
export const _BUILTIN_ALWAYS_PROMOTE: ReadonlySet<string> = new Set([
  "think",
  "continuum_headroom_retrieve",
]);

/** Last-run debug snapshot, updated each time applyToolAttention fires (playground reads it). */
const lastRunDebug: Record<string, unknown> = {};

/** A copy of the last-run debug snapshot. */
export function getLastRunDebug(): Record<string, unknown> {
  return { ...lastRunDebug };
}

type Dict = Record<string, unknown>;
const fnOf = (tool: unknown): Dict => ((tool as Dict | null)?.function ?? {}) as Dict;
const sortedNames = (names: Iterable<string>): string[] => [...names].sort(compareCodePoints);

/** The LLM-facing name of a tool dict (`""` when it has none). */
export function toolName(tool: unknown): string {
  return String(fnOf(tool).name ?? "");
}

/** `'name: description'` for a single tool. */
function toolOneLiner(tool: unknown): string {
  const fn = fnOf(tool);
  const name = String(fn.name ?? "");
  return name ? `${name}: ${"description" in fn ? pyStr(fn.description) : ""}` : "";
}

/** One-liner per tool: stable across turns for prompt caching. */
export function buildSummaryText(allTools: ToolLike[]): string {
  const body = allTools
    .map(toolOneLiner)
    .filter((ln) => ln)
    .map((ln) => `- ${ln}`)
    .join("\n");
  return `[Available tools]\n${body}\n\nIf a tool you need is listed above but its parameters are not available, output: NEED_TOOL:<tool_name>`;
}

/** True for Anthropic model names (prompt caching applies). */
export function isAnthropic(model: string): boolean {
  return model.startsWith("claude") || model.startsWith("anthropic/");
}

/** Return the most recent user message text. */
export function extractUserQuery(messages: Dict[]): string {
  for (const msg of [...messages].reverse()) {
    if (msg.role !== "user") continue;
    const content = "content" in msg ? msg.content : ""; // a None content is skipped, not ""
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === "object" && (part as Dict).type === "text") {
          return ((part as Dict).text ?? "") as string;
        }
      }
    }
  }
  return "";
}

/** The run-context slice the router uses (`RunContext` of `@shyftlabs/continuum-agent`). */
export interface ToolAttentionContext {
  metadata?: Dict | null;
}

/**
 * Per-agent router that filters tool schemas each turn via Milvus semantic search.
 *
 * Lifecycle: `router = new ToolAttentionRouter(config)`; `await router.initialize(allTools)` once
 * at agent startup; `await router.route(messages, allTools, context)` each turn.
 */
export class ToolAttentionRouter {
  _config: ToolAttentionConfig;
  _registry: ToolSummaryRegistry;
  _initialized = false;

  constructor(config: ToolAttentionConfig) {
    this._config = config;
    this._registry = new ToolSummaryRegistry(config);
  }

  /** Build the registry. Marks the router initialized even when the registry failed (fail-open). */
  async initialize(toolDefs: ToolLike[]): Promise<void> {
    await this._registry.initialize(toolDefs);
    this._initialized = true;
  }

  /**
   * Select tools to expose this turn.
   *
   * Returns null when routing is skipped so the caller falls back to all tools.
   */
  async route(
    messages: Dict[],
    allTools: ToolLike[],
    context: ToolAttentionContext,
  ): Promise<ToolLike[] | null> {
    if (!this._initialized || !this._registry.ready) return null;
    const total = allTools.length;
    if (total < this._config.minTools) return null;
    const query = extractUserQuery(messages);
    if (!query) return null;

    const k = Math.min(this._config.k, total);
    const routed = new Set(await this._registry.search(query, k));

    // Always-promote: builtins + config + handoff tools. A handoff is control flow, not a task
    // tool: if semantic routing drops it, the agent cannot reach a specialist on that turn.
    const always = new Set([..._BUILTIN_ALWAYS_PROMOTE, ...this._config.alwaysPromote]);
    const available = new Set<string>();
    for (const name of allTools.map(toolName)) {
      available.add(name);
      if (name.startsWith(HANDOFF_TOOL_PREFIX)) always.add(name);
    }

    // Hits are primary keys in a collection that outlives the process; a renamed or removed tool
    // can still win a top-k slot and vanish at the filter step below.
    const staleRouted = [...routed].filter((n) => !available.has(n));
    if (staleRouted.length > 0) {
      logger.warning(
        "tool-attention: %d of %d routed name(s) match no live tool and were dropped: %s. Stale embeddings in collection %r are consuming routing slots -- they are pruned on the next registry upsert.",
        staleRouted.length,
        routed.size,
        sortedNames(staleRouted),
        this._config.collectionName,
      );
    }

    // Only user-supplied entries are checked; the builtins are injected by getToolsForLlm() and
    // are legitimately absent from most tool lists.
    const unmatched = new Set(this._config.alwaysPromote.filter((n) => !available.has(n)));
    if (unmatched.size > 0) {
      logger.warning(
        "tool-attention: always_promote entries matched no tool: %s. Available: %s. Entries match the LLM-facing name exactly: for MCP tools that is <server>__<tool> when namespace_tools is on (the default) and the bare name when it is off. A name that looks right may also have been dropped by the tool-trust gate before reaching here.",
        sortedNames(unmatched),
        sortedNames(available),
      );
    }

    const promoted = new Set([...routed, ...always]);
    // Persisted for the hallucination gate, with the Phase 1 summary text (stable across turns).
    if (context.metadata != null) {
      context.metadata.promoted_tools = promoted;
      context.metadata.tool_summary_text = buildSummaryText(allTools);
    }

    const result = allTools.filter((t) => promoted.has(toolName(t)));
    logger.info(
      "tool-attention: %d/%d tools promoted — query=%r routed=%s always=%s",
      result.length,
      total,
      logContent(query),
      sortedNames(routed),
      sortedNames(always),
    );
    return result;
  }
}

/** The agent slice applyToolAttention uses (`BaseAgent` of `@shyftlabs/continuum-agent`). */
export interface ToolAttentionAgent {
  config?: { toolAttention?: ToolAttentionConfig | null } | null;
  metadata: Dict;
  model?: string | null;
  getToolsForLlm(): ToolLike[];
}

/**
 * Entry point called by Executor and StreamExecutor each turn.
 *
 * Returns the filtered tool list, or null to signal "use all tools". Never throws.
 */
export async function applyToolAttention(
  agent: ToolAttentionAgent,
  messages: Dict[],
  context: ToolAttentionContext,
): Promise<ToolLike[] | null> {
  const config = agent.config?.toolAttention;
  if (!config) return null;

  // Lazy-init: create the router once, kept on agent.metadata so it survives turns.
  let router = agent.metadata._tool_attention_router as ToolAttentionRouter | undefined;
  if (router == null) {
    router = new ToolAttentionRouter(config);
    const allTools = agent.getToolsForLlm();
    if (allTools.length > 0) await router.initialize(allTools);
    agent.metadata._tool_attention_router = router;
  }
  if (!router._initialized) return null;

  const allTools = agent.getToolsForLlm();
  if (allTools.length === 0) return null;

  let filtered: ToolLike[] | null;
  try {
    filtered = await router.route(messages, allTools, context);
  } catch (e) {
    logger.warning("tool-attention routing error (using all tools): %s", e);
    return null;
  }

  // Phase 1: a summary message so the LLM sees every tool name each turn; for Anthropic it carries
  // cache_control so the stable prefix gets prompt-cached.
  const model = agent.model || "";
  let phase1Injected = false;
  if (filtered !== null && context.metadata != null) {
    const summaryText = (context.metadata.tool_summary_text ?? "") as string;
    if (summaryText) {
      const msg: Dict = { role: "system", content: summaryText };
      if (isAnthropic(model)) msg.cache_control = { type: "ephemeral" };
      context.metadata.tool_summary_message = msg;
      phase1Injected = true;
    }
  }

  Object.assign(lastRunDebug, {
    router_active: filtered !== null,
    total_tools: allTools.length,
    promoted_tools: sortedNames((filtered ?? []).map(toolName)),
    phase1_injected: phase1Injected,
    phase1_preview: phase1Injected
      ? pySlice(String(context.metadata?.tool_summary_text ?? ""), 0, 300)
      : "",
    phase1_has_cache_control: isAnthropic(model),
  });
  return filtered;
}
