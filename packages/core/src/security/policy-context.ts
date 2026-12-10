// Port of continuum/security/policy_context.py: the ambient policy for data-label enforcement.
//
// The model-routing gate (and other label gates) needs the active run's policy store, subject and
// live data labels. They are published once per agent execution into a ContextVar and read by the
// gates as a fallback. Use `useActivePolicy(..., fn)` so the previous value is restored after `fn`.
//
// Concurrency: async work started inside `fn` inherits the value. worker_threads do NOT
// (AsyncLocalStorage does not cross threads), and an empty context means no policy, which every gate
// treats as "allow": never hand gated work (an LLM call, a memory operation) to a worker (finding F12).
import { ContextVar, type Token } from "../compat/context-var.js";
import type { PolicyStore } from "./policy.js";

/** The run context as the gates read it (the agent group's RunContext; 01-WP1). */
export interface PolicyRunContext {
  data_labels?: Iterable<string> | null;
  dataLabels?: Iterable<string> | null;
}

/** The policy context for the currently executing agent (frozen). */
export class ActivePolicy {
  readonly policyStore: PolicyStore;
  readonly subject: string;
  /** The live run context; labels are read from it on demand so taint added mid-run is seen. */
  readonly context: unknown;

  constructor(policyStore: PolicyStore, subject: string, context: unknown) {
    this.policyStore = policyStore;
    this.subject = subject;
    this.context = context;
    Object.freeze(this);
  }

  /** A copy of the context's current data labels. */
  get dataLabels(): Set<string> {
    const ctx = this.context as PolicyRunContext | null | undefined;
    return new Set(ctx?.data_labels || ctx?.dataLabels || []);
  }
}

const activePolicy = new ContextVar<ActivePolicy | null>("active_policy", { default: null });

/** The policy context for the current async context, or null. */
export function getActivePolicy(): ActivePolicy | null {
  return activePolicy.get();
}

/**
 * The effective [policyStore, subject, dataLabels] for a gate. Explicit arguments win; when no
 * policy store is passed, fall back to the ambient policy published for the current run.
 */
export function resolveActivePolicy(
  policyStore: PolicyStore | null | undefined,
  subject: string | null | undefined,
  dataLabels: Set<string> | null | undefined,
): [PolicyStore | null, string | null, Set<string> | null] {
  if (policyStore == null) {
    const ambient = activePolicy.get();
    if (ambient !== null) {
      return [ambient.policyStore, ambient.subject, dataLabels ?? ambient.dataLabels];
    }
  }
  return [policyStore ?? null, subject ?? null, dataLabels ?? null];
}

/** Publish the active policy for the rest of the current context; pass the token to reset it. */
export function setActivePolicy(
  policyStore: PolicyStore,
  subject: string,
  context: unknown,
): Token<ActivePolicy | null> {
  return activePolicy.set(new ActivePolicy(policyStore, subject, context));
}

/** Restore the previous active policy (throws ContextVarTokenError from another context). */
export function resetActivePolicy(token: Token<ActivePolicy | null>): void {
  activePolicy.reset(token);
}

/** Run `fn` with the active policy published; the previous value is restored after (nests). */
export function useActivePolicy<R>(
  policyStore: PolicyStore,
  subject: string,
  context: unknown,
  fn: () => R,
): R {
  return activePolicy.run(new ActivePolicy(policyStore, subject, context), fn);
}
