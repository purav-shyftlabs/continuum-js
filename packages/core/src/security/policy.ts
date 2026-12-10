// Port of continuum/security/policy.py: the deny-overrides access control policy engine.
//
// Subjects are agent names or data labels (glob patterns); resources are tool names, memory scopes
// or data labels (glob patterns). Deny always overrides allow. If no policy matches, the result is
// `PolicyStore.defaultEffect` ("allow" by default; "deny", or `PolicyStore.defaultDeny()`, fails
// closed). Globs use the hand-ported CPython fnmatch: `*` crosses "/" exactly as in Python.
import { fnmatch } from "../compat/fnmatch.js";

/** Fields of an {@link AccessPolicy}. */
export interface AccessPolicyInit {
  name: string;
  subjects: string[];
  resources: string[];
  /** "allow" or "deny". Deny overrides allow when both match; any other value never matches. */
  effect: string;
  /** Shown to the LLM when this policy denies a request. */
  denialMessage?: string;
}

/** A single access control rule. */
export class AccessPolicy {
  name: string;
  /** Glob patterns matched against the caller identity (agent name, data label). */
  subjects: string[];
  /** Glob patterns matched against the resource ("tool:delete_*", "memory:user_*", "data:pii"). */
  resources: string[];
  effect: string;
  denialMessage: string;

  constructor(init: AccessPolicyInit) {
    this.name = init.name;
    this.subjects = init.subjects;
    this.resources = init.resources;
    this.effect = init.effect;
    this.denialMessage = init.denialMessage ?? "";
  }
}

/** Fields of a {@link PolicyDecision}. */
export interface PolicyDecisionInit {
  allowed: boolean;
  policyName?: string | null;
  reason?: string;
  denialMessage?: string;
}

/** Result of an access check. */
export class PolicyDecision {
  allowed: boolean;
  policyName: string | null;
  reason: string;
  denialMessage: string;

  constructor(init: PolicyDecisionInit) {
    this.allowed = init.allowed;
    this.policyName = init.policyName ?? null;
    this.reason = init.reason ?? "";
    this.denialMessage = init.denialMessage ?? "";
  }
}

/** Options for {@link PolicyStore} (Python `PolicyStore(_policies=[...], default_effect=...)`). */
export interface PolicyStoreOptions {
  policies?: AccessPolicy[];
  /** Result when no policy matches: "allow" (historical open default) or "deny" (fail closed). */
  defaultEffect?: string;
}

function str(value: unknown, what: string): string {
  // Python's fnmatch raises TypeError on a non-string; never coerce (String(undefined) could match "*").
  if (typeof value !== "string")
    throw new TypeError(`${what} must be a string, not ${typeof value}`);
  return value;
}

function matchesAny(value: string, patterns: Iterable<string>): boolean {
  for (const pattern of patterns) if (fnmatch(value, str(pattern, "policy pattern"))) return true;
  return false;
}

/**
 * In-memory policy store with deny-overrides evaluation:
 *   1. any matching explicit deny -> DENY;
 *   2. any matching explicit allow -> ALLOW;
 *   3. no match -> `defaultEffect` ("allow" unless set to "deny").
 *
 * MCP tool resources are namespaced (`tool:<server>__<name>`): scope a whole server with
 * `tool:weather__*`. With the default "allow", a deny rule that matches nothing stops blocking
 * rather than failing closed.
 */
export class PolicyStore {
  private policies: AccessPolicy[];
  defaultEffect: string;

  constructor(options: PolicyStoreOptions = {}) {
    this.policies = [...(options.policies ?? [])];
    this.defaultEffect = options.defaultEffect ?? "allow";
  }

  /** A fail-closed store: anything not explicitly allowed is denied. */
  static defaultDeny(policies?: AccessPolicy[] | null): PolicyStore {
    const store = new PolicyStore({ defaultEffect: "deny" });
    for (const policy of policies ?? []) store.addPolicy(policy);
    return store;
  }

  /** Add a policy, replacing any existing policy with the same name. */
  addPolicy(policy: AccessPolicy): void {
    this.policies = this.policies.filter((p) => p.name !== policy.name);
    this.policies.push(policy);
  }

  /** Remove a policy by name. Returns true if it existed. */
  removePolicy(name: string): boolean {
    const before = this.policies.length;
    this.policies = this.policies.filter((p) => p.name !== name);
    return this.policies.length < before;
  }

  listPolicies(): AccessPolicy[] {
    return [...this.policies];
  }

  /**
   * Evaluate policies for (subject, resource). `subject` may be several identities (the agent name
   * plus the run's data labels); a policy matches if ANY of them matches its subject globs. Invalid
   * input throws a TypeError, never an allow.
   */
  check(subject: string | Iterable<string>, resource: string): PolicyDecision {
    const subjects =
      typeof subject === "string"
        ? [subject]
        : [...(subject as Iterable<unknown>)].map((s) => str(s, "subject"));
    str(resource, "resource");

    let denyMatch: AccessPolicy | null = null;
    let allowMatch: AccessPolicy | null = null;
    for (const policy of this.policies) {
      if (!subjects.some((s) => matchesAny(s, policy.subjects))) continue;
      if (!matchesAny(resource, policy.resources)) continue;
      if (policy.effect === "deny") {
        denyMatch = policy;
        break; // deny found, no need to keep searching
      }
      if (policy.effect === "allow" && allowMatch === null) allowMatch = policy;
    }

    if (denyMatch !== null) {
      return new PolicyDecision({
        allowed: false,
        policyName: denyMatch.name,
        reason: `explicit deny by policy '${denyMatch.name}'`,
        denialMessage: denyMatch.denialMessage,
      });
    }
    if (allowMatch !== null) {
      return new PolicyDecision({
        allowed: true,
        policyName: allowMatch.name,
        reason: `explicit allow by policy '${allowMatch.name}'`,
      });
    }
    if (this.defaultEffect === "deny") {
      return new PolicyDecision({
        allowed: false,
        reason: "no matching policy (closed default — default-deny)",
        denialMessage: "No policy explicitly allows this access (default-deny).",
      });
    }
    return new PolicyDecision({ allowed: true, reason: "no matching policy (open default)" });
  }
}
