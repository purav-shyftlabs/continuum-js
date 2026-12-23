// Port of continuum/agent/config.py (part 1): memory, handoff, reflection, agent and runner
// configuration. Workflow and router configs are in config-workflow.ts. Plain classes, as Python's
// dataclasses: no type validation beyond what Python checks. Wire keys stay snake_case (toDict).

import { compareCodePoints, env, pyFloatRepr, pyRepr, settings } from "@shyftlabs/continuum-core";
import type { ContextManagementConfig } from "@shyftlabs/continuum-llm";
import type { ToolApprovalHandler } from "@shyftlabs/continuum-tools";
import { HistorySummarizationMode, MemoryScope } from "./types/enums.js";
import { orDefault, pyEnum, pyError, pyGet } from "./utils/py-compat.js";

export type { ToolApprovalHandler } from "@shyftlabs/continuum-tools";

/** Given the facts mem0 extracted (offered one at a time), returns the ones allowed to be stored. */
export type MemoryPreStoreFilter = (facts: string[]) => string[];
/** What to do with recalled rows that carry provenance labels. */
export type MemoryRecallAction = "fence" | "drop" | "block";
/** Fired with the final list of stored fact texts after add + filter. */
export type MemoryOnStoredCallback = (facts: string[]) => void;
/** Input scanner: `(text) => [sanitizedText, isSafe, reason]`; a scanner that throws blocks. */
export type InputScanner = (text: string) => [string, boolean, string | null];
/** Output scanner: `(prompt, output) => [sanitizedOutput, isSafe, reason]`. */
export type OutputScanner = (prompt: string, output: string) => [string, boolean, string | null];

/**
 * The tool-attention settings `AgentConfig` carries (`ToolAttentionConfig` of
 * `@shyftlabs/continuum-tools`' tool attention; typed structurally so the agent does not load it).
 */
export interface ToolAttentionConfigLike {
  k: number;
  minTools: number;
  threshold: number;
  alwaysPromote: string[];
  collectionName: string;
  embeddingModel: string;
  embeddingDim: number;
}

/** Constructor fields of {@link AgentMemoryConfig}. */
export interface AgentMemoryConfigInit {
  searchMemories?: boolean;
  searchScope?: MemoryScope;
  searchLimit?: number;
  searchThreshold?: number;
  storeMemories?: boolean;
  storeScope?: MemoryScope;
  storeAssistantMessages?: boolean;
  storeUserMessages?: boolean;
  extractionPrompt?: string | null;
  preStoreFilter?: MemoryPreStoreFilter | null;
  onStored?: MemoryOnStoredCallback | null;
  onLabeledRecall?: MemoryRecallAction;
  scopeDataLabels?: Record<string, Set<string>>;
  broadcastLearnings?: boolean;
  broadcastTo?: string[] | null;
  broadcastThreshold?: number;
}

/** Configuration for agent memory behavior: how the agent uses long-term memory (mem0). */
export class AgentMemoryConfig {
  /** Whether to search long-term memory. */
  searchMemories: boolean;
  searchScope: MemoryScope;
  /** Number of memories to retrieve. */
  searchLimit: number;
  /** Minimum similarity score. */
  searchThreshold: number;
  storeMemories: boolean;
  storeScope: MemoryScope;
  storeAssistantMessages: boolean;
  storeUserMessages: boolean;
  /** Custom fact-extraction prompt; `null` uses mem0's default. */
  extractionPrompt: string | null;
  /** Gate on each extracted fact before it is written; fails closed (a throwing filter rejects). */
  preStoreFilter: MemoryPreStoreFilter | null;
  onStored: MemoryOnStoredCallback | null;
  /** Recall of labelled rows: "fence" (default), "drop" or "block". */
  onLabeledRecall: MemoryRecallAction;
  /** Memory scope -> data labels; a retrieval from that scope taints the run. */
  scopeDataLabels: Record<string, Set<string>>;
  broadcastLearnings: boolean;
  broadcastTo: string[] | null;
  broadcastThreshold: number;

  constructor(init: AgentMemoryConfigInit = {}) {
    this.searchMemories = init.searchMemories ?? true;
    this.searchScope = init.searchScope ?? MemoryScope.USER;
    this.searchLimit = init.searchLimit ?? 5;
    this.searchThreshold = init.searchThreshold ?? 0.0;
    this.storeMemories = init.storeMemories ?? true;
    this.storeScope = init.storeScope ?? MemoryScope.USER;
    this.storeAssistantMessages = init.storeAssistantMessages ?? true;
    this.storeUserMessages = init.storeUserMessages ?? true;
    this.extractionPrompt = init.extractionPrompt ?? null;
    this.preStoreFilter = init.preStoreFilter ?? null;
    this.onStored = init.onStored ?? null;
    this.onLabeledRecall = init.onLabeledRecall ?? "fence";
    this.scopeDataLabels = init.scopeDataLabels ?? {};
    this.broadcastLearnings = init.broadcastLearnings ?? false;
    this.broadcastTo = init.broadcastTo ?? null;
    this.broadcastThreshold = init.broadcastThreshold ?? 0.8;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      search_memories: this.searchMemories,
      search_scope: this.searchScope,
      search_limit: this.searchLimit,
      search_threshold: this.searchThreshold,
      store_memories: this.storeMemories,
      store_scope: this.storeScope,
      store_assistant_messages: this.storeAssistantMessages,
      store_user_messages: this.storeUserMessages,
      broadcast_learnings: this.broadcastLearnings,
      broadcast_to: this.broadcastTo,
      broadcast_threshold: this.broadcastThreshold,
    };
  }

  /** Create from dictionary (`ValueError` on an unknown scope, as Python's enum). */
  static fromDict(data: Record<string, unknown>): AgentMemoryConfig {
    // A present key wins even when null (Python `dict.get`), so no `??` defaults here.
    const c = new AgentMemoryConfig({
      searchScope: pyEnum(MemoryScope, "MemoryScope", pyGet(data, "search_scope", "user")),
      storeScope: pyEnum(MemoryScope, "MemoryScope", pyGet(data, "store_scope", "user")),
    });
    c.searchMemories = pyGet(data, "search_memories", true);
    c.searchLimit = pyGet(data, "search_limit", 5);
    c.searchThreshold = pyGet(data, "search_threshold", 0.0);
    c.storeMemories = pyGet(data, "store_memories", true);
    c.storeAssistantMessages = pyGet(data, "store_assistant_messages", true);
    c.storeUserMessages = pyGet(data, "store_user_messages", true);
    c.broadcastLearnings = pyGet(data, "broadcast_learnings", false);
    c.broadcastTo = pyGet(data, "broadcast_to", null);
    c.broadcastThreshold = pyGet(data, "broadcast_threshold", 0.8);
    return c;
  }
}

/** Constructor fields of {@link HandoffConfig}. */
export interface HandoffConfigInit {
  transferHistory?: boolean;
  summarizeHistory?: boolean;
  summarizationMode?: HistorySummarizationMode;
  recentMessages?: number;
  summaryModel?: string | null;
  returnToParent?: boolean;
  maxHandoffDepth?: number;
}

/** Configuration for agent handoff behavior. */
export class HandoffConfig {
  /** Pass conversation history. */
  transferHistory: boolean;
  /** Summarize before transfer. */
  summarizeHistory: boolean;
  summarizationMode: HistorySummarizationMode;
  /** Recent messages for hybrid mode. */
  recentMessages: number;
  /** Model for summarization (default: the agent's model). */
  summaryModel: string | null;
  /** Return control after completion. */
  returnToParent: boolean;
  /** Max nested handoffs. */
  maxHandoffDepth: number;

  constructor(init: HandoffConfigInit = {}) {
    this.transferHistory = init.transferHistory ?? true;
    this.summarizeHistory = init.summarizeHistory ?? true;
    this.summarizationMode = init.summarizationMode ?? HistorySummarizationMode.HYBRID;
    this.recentMessages = init.recentMessages ?? 5;
    this.summaryModel = init.summaryModel ?? null;
    this.returnToParent = init.returnToParent ?? true;
    this.maxHandoffDepth = init.maxHandoffDepth ?? 10;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      transfer_history: this.transferHistory,
      summarize_history: this.summarizeHistory,
      summarization_mode: this.summarizationMode,
      recent_messages: this.recentMessages,
      summary_model: this.summaryModel,
      return_to_parent: this.returnToParent,
      max_handoff_depth: this.maxHandoffDepth,
    };
  }
}

/** The verdict modes a quality gate (ReflectionAgent, ...) can act on. */
export const VERDICT_MODES: ReadonlySet<string> = new Set(["llm", "system_one_classifier"]);

/**
 * Reject a verdict_mode or pass threshold the gate cannot act on (`ValueError`). Python keeps it in
 * workflow/_quality_gate.py; it lives here so config does not import the workflow (spec 01 §4.6).
 */
export function validateGateSettings(verdictMode: string, threshold: number): void {
  if (!VERDICT_MODES.has(verdictMode)) {
    throw pyError(
      "ValueError",
      `verdict_mode must be one of ${pyRepr([...VERDICT_MODES].sort(compareCodePoints))}, got ${pyRepr(verdictMode)}`,
    );
  }
  if (!(threshold > 0 && threshold <= 1)) {
    // A Python float field prints as one (`2.0`, `nan`).
    throw pyError(
      "ValueError",
      `system_one_pass_threshold must be in (0, 1], got ${pyFloatRepr(threshold)}`,
    );
  }
}

/** The default ReflectionAgent critique prompt. */
export const DEFAULT_CRITIQUE_PROMPT: string =
  "Review the response above. Reply ONLY 'PASS' if it fully answers the request, " +
  "or 'NEEDS IMPROVEMENT: <reason>' if not.";

/** Constructor fields of {@link ReflectionConfig}. */
export interface ReflectionConfigInit {
  critiquePrompt?: string;
  maxReflections?: number;
  reflectionModel?: string | null;
  reflectionTemperature?: number | null;
  reflectionMaxTokens?: number | null;
  verdictMode?: "llm" | "system_one_classifier";
  systemOneBackend?: string | null;
  systemOnePassThreshold?: number;
}

/** Configuration for ReflectionAgent self-critique behavior. */
export class ReflectionConfig {
  critiquePrompt: string;
  maxReflections: number;
  /** Defaults to the inner agent's model. */
  reflectionModel: string | null;
  /** Critique-call temperature; `null` inherits the inner agent's. */
  reflectionTemperature: number | null;
  /** Critique-call max_tokens; `null` = the normal LLM default. */
  reflectionMaxTokens: number | null;
  /** "system_one_classifier": a System One classifier may approve before the critique call. */
  verdictMode: "llm" | "system_one_classifier";
  systemOneBackend: string | null;
  systemOnePassThreshold: number;

  constructor(init: ReflectionConfigInit = {}) {
    this.critiquePrompt = init.critiquePrompt ?? DEFAULT_CRITIQUE_PROMPT;
    this.maxReflections = init.maxReflections ?? 2;
    this.reflectionModel = init.reflectionModel ?? null;
    this.reflectionTemperature = init.reflectionTemperature ?? null;
    this.reflectionMaxTokens = init.reflectionMaxTokens ?? null;
    this.verdictMode = init.verdictMode ?? "llm";
    this.systemOneBackend = init.systemOneBackend ?? null;
    this.systemOnePassThreshold = init.systemOnePassThreshold ?? 0.9;
    validateGateSettings(this.verdictMode, this.systemOnePassThreshold);
  }
}

/** Constructor fields of {@link AgentConfig}. */
export interface AgentConfigInit {
  model?: string;
  temperature?: number | null;
  maxTokens?: number | null;
  maxTurns?: number;
  timeout?: number;
  retryCount?: number;
  maxConsecutiveHandoffs?: number;
  memory?: AgentMemoryConfig;
  handoff?: HandoffConfig;
  contextManagement?: ContextManagementConfig | null;
  toolAttention?: ToolAttentionConfigLike | null;
  inputSanitization?: boolean;
  injectionDetection?: boolean;
  strictSecurity?: boolean;
  outputType?: "text" | "json" | "structured";
  reasoningMode?: boolean;
  reactMode?: boolean;
  sessionHistoryTurns?: number | null;
  requireContext?: boolean;
  retrievalTopK?: number | null;
  rerankEnabled?: boolean | null;
  ragContext?: string | null;
  inputScanners?: InputScanner[];
  outputScanners?: OutputScanner[];
  toolDataLabels?: Record<string, Set<string>>;
  toolApproval?: Iterable<string>;
  approvalHandler?: ToolApprovalHandler | null;
  approvalTimeout?: number;
  interruptOnDefer?: boolean;
  stagePriority?: number;
  traceAllTurns?: boolean;
  logToSession?: boolean;
}

/** Configuration for a single agent. */
export class AgentConfig {
  /** Defaults to `settings.defaultLlmModel`, read at construction. */
  model: string;
  /** `null` omits temperature from LLM calls. */
  temperature: number | null;
  maxTokens: number | null;
  /** Max conversation turns. */
  maxTurns: number;
  /** Timeout in seconds. */
  timeout: number;
  retryCount: number;
  /** Same request to the same target this many times in a row counts as a handoff loop. */
  maxConsecutiveHandoffs: number;
  memory: AgentMemoryConfig;
  handoff: HandoffConfig;
  /** `null` = global defaults. */
  contextManagement: ContextManagementConfig | null;
  /** Per-turn tool-schema routing; `null` = disabled (all schemas every turn). */
  toolAttention: ToolAttentionConfigLike | null;
  inputSanitization: boolean;
  /** ADVISORY ONLY: logs a warning; `inputScanners` is what can refuse an input. */
  injectionDetection: boolean;
  /** Construction fails when side-effectful tools have no policy_store. */
  strictSecurity: boolean;
  outputType: "text" | "json" | "structured";
  /** Two-pass: silent think-first LLM call before the turn loop. */
  reasoningMode: boolean;
  /** ReAct: adds the think tool when the agent has tools. */
  reactMode: boolean;
  /** `null` = default (20 turns). */
  sessionHistoryTurns: number | null;
  /** Skip the LLM and return a no-knowledge message when no RAG context was found. */
  requireContext: boolean;
  retrievalTopK: number | null;
  rerankEnabled: boolean | null;
  /** RAG chunks injected after conversation history. */
  ragContext: string | null;
  /** Input scanners; one that throws blocks (fail closed). */
  inputScanners: InputScanner[];
  outputScanners: OutputScanner[];
  /** Tool name -> data labels; a result from that tool taints the run. */
  toolDataLabels: Record<string, Set<string>>;
  /** fnmatch patterns of tools a person must approve before they run (F7). No default list. */
  toolApproval: Set<string>;
  /** Who decides. Declaring tools without a handler is reported once. */
  approvalHandler: ToolApprovalHandler | null;
  /** Seconds to wait for a person; fails closed. */
  approvalTimeout: number;
  /**
   * TS-only: a deferred approval pauses the run (`run()`, `runStream()`, inside a handoff target
   * or a Sequential step; resume with `AgentRunner.resume` / `resumeStream`) instead of telling
   * the model APPROVAL PENDING. Default false.
   */
  interruptOnDefer: boolean;
  /** Dispatch priority of this agent's LLM calls (1 lowest, 10 highest). */
  stagePriority: number;
  traceAllTurns: boolean;
  logToSession: boolean;

  constructor(init: AgentConfigInit = {}) {
    this.model = init.model ?? settings.defaultLlmModel;
    this.temperature = orDefault(init.temperature, 0.7);
    this.maxTokens = init.maxTokens ?? null;
    this.maxTurns = init.maxTurns ?? 25;
    this.timeout = init.timeout ?? 300;
    this.retryCount = init.retryCount ?? 3;
    this.maxConsecutiveHandoffs = init.maxConsecutiveHandoffs ?? 3;
    this.memory = init.memory ?? new AgentMemoryConfig();
    this.handoff = init.handoff ?? new HandoffConfig();
    this.contextManagement = init.contextManagement ?? null;
    this.toolAttention = init.toolAttention ?? null;
    this.inputSanitization = init.inputSanitization ?? true;
    this.injectionDetection = init.injectionDetection ?? false;
    this.strictSecurity = init.strictSecurity ?? false;
    this.outputType = init.outputType ?? "text";
    this.reasoningMode = init.reasoningMode ?? false;
    this.reactMode = init.reactMode ?? false;
    this.sessionHistoryTurns = init.sessionHistoryTurns ?? null;
    this.requireContext = init.requireContext ?? false;
    this.retrievalTopK = init.retrievalTopK ?? null;
    this.rerankEnabled = init.rerankEnabled ?? null;
    this.ragContext = init.ragContext ?? null;
    this.inputScanners = init.inputScanners ?? [];
    this.outputScanners = init.outputScanners ?? [];
    this.toolDataLabels = init.toolDataLabels ?? {};
    this.toolApproval = new Set(init.toolApproval ?? []);
    this.approvalHandler = init.approvalHandler ?? null;
    this.approvalTimeout = init.approvalTimeout ?? 30.0;
    this.interruptOnDefer = init.interruptOnDefer ?? false;
    this.stagePriority = init.stagePriority ?? 5;
    this.traceAllTurns = init.traceAllTurns ?? true;
    this.logToSession = init.logToSession ?? true;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    const ta = this.toolAttention;
    return {
      model: this.model,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      max_turns: this.maxTurns,
      timeout: this.timeout,
      retry_count: this.retryCount,
      memory: this.memory.toDict(),
      handoff: this.handoff.toDict(),
      context_management: this.contextManagement ? this.contextManagement.toDict() : null,
      input_sanitization: this.inputSanitization,
      injection_detection: this.injectionDetection,
      strict_security: this.strictSecurity,
      output_type: this.outputType,
      reasoning_mode: this.reasoningMode,
      react_mode: this.reactMode,
      trace_all_turns: this.traceAllTurns,
      log_to_session: this.logToSession,
      tool_attention: ta
        ? {
            k: ta.k,
            min_tools: ta.minTools,
            threshold: ta.threshold,
            always_promote: ta.alwaysPromote,
            collection_name: ta.collectionName,
            embedding_model: ta.embeddingModel,
            embedding_dim: ta.embeddingDim,
          }
        : null,
    };
  }
}

/** Constructor fields of {@link RunnerConfig}. */
export interface RunnerConfigInit {
  defaultMaxTurns?: number;
  defaultTimeout?: number;
  persistState?: boolean;
  stateTtl?: number;
  parallelToolCalls?: boolean;
  maxParallelTools?: number;
  toolTimeout?: number;
  retryOnError?: boolean;
  maxRetries?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldown?: number;
  traceEnabled?: boolean;
  runStateSecret?: string | null;
}

/** Configuration for the agent runner. */
export class RunnerConfig {
  defaultMaxTurns: number;
  defaultTimeout: number;
  /** Defaults to `settings.persistRunState` (env PERSIST_RUN_STATE), read at construction. */
  persistState: boolean;
  /** State TTL in seconds (24 hours). */
  stateTtl: number;
  parallelToolCalls: boolean;
  maxParallelTools: number;
  /** Per-tool timeout in seconds. */
  toolTimeout: number;
  retryOnError: boolean;
  maxRetries: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldown: number;
  traceEnabled: boolean;
  /** TS-only: signs paused run states (env CONTINUUM_RUN_STATE_SECRET); never in `toDict()`. */
  runStateSecret: string | null;

  constructor(init: RunnerConfigInit = {}) {
    this.defaultMaxTurns = init.defaultMaxTurns ?? 25;
    this.defaultTimeout = init.defaultTimeout ?? 300;
    this.persistState = init.persistState ?? settings.persistRunState;
    this.stateTtl = init.stateTtl ?? 3600 * 24;
    this.parallelToolCalls = init.parallelToolCalls ?? true;
    this.maxParallelTools = init.maxParallelTools ?? 5;
    this.toolTimeout = init.toolTimeout ?? 60;
    this.retryOnError = init.retryOnError ?? true;
    this.maxRetries = init.maxRetries ?? 3;
    this.circuitBreakerThreshold = init.circuitBreakerThreshold ?? 5;
    this.circuitBreakerCooldown = init.circuitBreakerCooldown ?? 60;
    this.traceEnabled = init.traceEnabled ?? true;
    this.runStateSecret = init.runStateSecret || env("CONTINUUM_RUN_STATE_SECRET") || null;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      default_max_turns: this.defaultMaxTurns,
      default_timeout: this.defaultTimeout,
      persist_state: this.persistState,
      state_ttl: this.stateTtl,
      parallel_tool_calls: this.parallelToolCalls,
      max_parallel_tools: this.maxParallelTools,
      tool_timeout: this.toolTimeout,
      retry_on_error: this.retryOnError,
      max_retries: this.maxRetries,
      circuit_breaker_threshold: this.circuitBreakerThreshold,
      circuit_breaker_cooldown: this.circuitBreakerCooldown,
      trace_enabled: this.traceEnabled,
    };
  }
}
