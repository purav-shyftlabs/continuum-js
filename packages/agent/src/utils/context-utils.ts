// Port of continuum/agent/utils/context_utils.py.
import { type PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import type { ToolContextState } from "@shyftlabs/continuum-tools";
import { generateRunId } from "../types/enums.js";
import { RunContext } from "../types/run-context.js";

/** Marker set on methods wrapped by {@link publishActivePolicy} (Python `__publishes_active_policy__`). */
export const PUBLISHES_ACTIVE_POLICY: unique symbol = Symbol.for("continuum.publishesActivePolicy");

/** The agent a workflow `execute()` runs on: its name and optional policy store. */
export interface PolicyOwner {
  name: string;
  policyStore?: PolicyStore | null;
}

/** A method wrapped by {@link publishActivePolicy}. */
export type PolicyPublishingMethod<F> = F & {
  readonly [PUBLISHES_ACTIVE_POLICY]: true;
  readonly publishesActivePolicy: true;
};

/** The RunContext among the call args: an options object's `context` first, then a positional one. */
function findContext(args: unknown[]): RunContext | null {
  for (const a of args) {
    const ctx = (a as { context?: unknown } | null)?.context;
    if (!(a instanceof RunContext) && ctx instanceof RunContext) return ctx;
  }
  return (args.find((a) => a instanceof RunContext) as RunContext | undefined) ?? null;
}

/**
 * Wrap a workflow `execute()` method so it publishes the agent's policy context for the call's
 * duration.
 *
 * Workflow agents run via `execute()` rather than `AgentRunner.run`, so the run-level ambient
 * publisher doesn't wrap them. Without this, an orchestrator's own coordination LLM calls
 * (split/merge/synthesize/critique/route) would bypass the data-label model-routing and telemetry
 * gates. The RunContext is located among the call args (positional, or an options object's
 * `context`); if none is present the method runs unchanged. Apply it to `Class.prototype.execute`.
 */
export function publishActivePolicy<T extends PolicyOwner, A extends unknown[], R>(
  method: (this: T, ...args: A) => Promise<R>,
): PolicyPublishingMethod<(this: T, ...args: A) => Promise<R>> {
  async function wrapper(this: T, ...args: A): Promise<R> {
    const ctx = findContext(args);
    if (ctx === null) return method.apply(this, args);
    // Python passes `getattr(self, "policy_store", None)` through, None included.
    const store = (this.policyStore ?? null) as PolicyStore;
    return useActivePolicy(store, this.name, ctx, () => method.apply(this, args));
  }
  Object.defineProperty(wrapper, "name", { value: method.name });
  return Object.assign(wrapper, {
    [PUBLISHES_ACTIVE_POLICY]: true as const,
    publishesActivePolicy: true as const,
  });
}

/** Options of {@link createRunContext}. */
export interface CreateRunContextOptions {
  /** Run ID (generated when omitted or empty). */
  runId?: string | null;
  sessionId?: string | null;
  /** Conversation ID (chat window ID from the caller). */
  conversationId?: string | null;
  userId?: string | null;
  traceId?: string | null;
  /** Maximum conversation turns (default 25). */
  maxTurns?: number;
  metadata?: Record<string, unknown> | null;
  tags?: string[] | null;
  /**
   * Initial data-sensitivity labels (run-level provenance), e.g. a request from an endpoint already
   * known to carry "pii". Taints the run from the start.
   */
  dataLabels?: Iterable<string> | null;
}

/** Create a run context with default values. */
export function createRunContext(options: CreateRunContextOptions = {}): RunContext {
  return new RunContext({
    runId: options.runId || generateRunId(),
    sessionId: options.sessionId ?? null,
    conversationId: options.conversationId ?? null,
    userId: options.userId ?? null,
    traceId: options.traceId ?? null,
    maxTurns: options.maxTurns ?? 25,
    metadata: options.metadata || {},
    tags: options.tags || [],
    dataLabels: new Set(options.dataLabels ?? []),
  });
}

/**
 * System prompt injection for tool context awareness, or `null` when the state is empty. When a
 * namespace already holds a `session_id`, tells the LLM not to create a new session.
 */
export function injectToolContextToPrompt(contextState: ToolContextState): string | null {
  if (contextState.isEmpty()) return null;
  const baseContext = contextState.toPromptContext();
  const hasSessionId = contextState
    .getAllNamespaces()
    .some((ns) => Boolean(contextState.get(ns, "session_id")));
  if (hasSessionId) {
    return (
      `${baseContext}\n\n` +
      "IMPORTANT: A session already exists. Do NOT call create_session again. " +
      "Use the existing session_id for all tool calls that require it."
    );
  }
  return baseContext;
}
