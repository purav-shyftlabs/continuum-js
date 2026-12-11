// Port of continuum/memory/scopes.py: the scope registry and the MemoryScope value object.
//
// Adding a scope needs no code change: `registerScope("team", { requiredField: "team_id" })`, then
// `MemoryScope.fromIsolationMode("team", { customIds: { team_id: "team-123" } })`.
//
// Identifier values are typed as strings, but like Python nothing checks that at runtime: a number
// or a list passes through unchanged (tests/unit/test_memory_adversarial.py documents the gap).
// Missing-value checks follow Python truthiness, so "" counts as missing.
import { pyRepr } from "@shyftlabs/continuum-core";
import { truthy } from "./truthy.js";

/** Definition of a memory scope type. */
export interface ScopeDefinition {
  name: string;
  /** Field required for this scope (null for shared-like scopes). */
  requiredField: string | null;
  description: string;
  /** Fixed identifiers for shared-like scopes. */
  defaultIdentifier: Record<string, string> | null;
}

/** Options of {@link registerScope}. */
export interface RegisterScopeOptions {
  requiredField?: string | null;
  description?: string;
  defaultIdentifier?: Record<string, string> | null;
}

// A Map keeps registration order (list_scopes) and never resolves prototype keys.
const SCOPE_REGISTRY = new Map<string, ScopeDefinition>();

/**
 * Register a new scope type (or replace one with the same name).
 *
 * @example registerScope("team", { requiredField: "team_id", description: "Memories isolated per team" })
 * @example registerScope("global", { defaultIdentifier: { agent_id: "global" } })
 */
export function registerScope(name: string, options: RegisterScopeOptions = {}): void {
  SCOPE_REGISTRY.set(name, {
    name,
    requiredField: options.requiredField ?? null,
    description: options.description ?? "",
    defaultIdentifier: options.defaultIdentifier ?? null,
  });
}

/** Get a scope definition by name; throws (Python ValueError) for an unknown scope. */
export function getScopeDefinition(name: string): ScopeDefinition {
  const def = SCOPE_REGISTRY.get(name);
  if (!def) {
    const available = [...SCOPE_REGISTRY.keys()].join(", ") || "none";
    throw new Error(
      `Unknown scope type: ${name}. Available scopes: ${available}. ` +
        "Use register_scope() to add new scope types.",
    );
  }
  return def;
}

/** List all registered scope names, in registration order. */
export function listScopes(): string[] {
  return [...SCOPE_REGISTRY.keys()];
}

/** Check if a scope is registered. */
export function isScopeRegistered(name: string): boolean {
  return SCOPE_REGISTRY.has(name);
}

registerScope("shared", {
  description: "Shared across all users/agents",
  defaultIdentifier: { agent_id: "shared" },
});
registerScope("user", { requiredField: "user_id", description: "Memories isolated per user" });
registerScope("agent", { requiredField: "agent_id", description: "Memories isolated per agent" });
registerScope("conversation", {
  requiredField: "conversation_id",
  description: "Memories isolated per conversation",
});

/** Built-in isolation levels; scopes added with registerScope() need no entry here. */
export const MemoryIsolationLevel = {
  SHARED: "shared",
  USER: "user",
  AGENT: "agent",
  CONVERSATION: "conversation",
} as const;
/** One of the {@link MemoryIsolationLevel} values. */
export type MemoryIsolationLevel = (typeof MemoryIsolationLevel)[keyof typeof MemoryIsolationLevel];

/** Fields of a {@link MemoryScope}. */
export interface MemoryScopeInit {
  userId?: string | null;
  agentId?: string | null;
  conversationId?: string | null;
  /** Identifiers of custom scopes (e.g. `team_id`). */
  customIdentifiers?: Record<string, string>;
}

/** Identifiers passed to {@link MemoryScope.fromIsolationMode} / {@link MemoryScope.fromIdentifiers}. */
export interface ScopeIdentifiers {
  userId?: string | null;
  agentId?: string | null;
  conversationId?: string | null;
  /** Python `**custom_ids`, e.g. `{ team_id: "team-123" }`. */
  customIds?: Record<string, string>;
}

const BUILTIN = ["user_id", "agent_id", "conversation_id"] as const;
type Builtin = (typeof BUILTIN)[number];
const isBuiltin = (k: string): k is Builtin => (BUILTIN as readonly string[]).includes(k);

/** Python `dict.get(key)` on a plain object without reaching its prototype. */
const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.hasOwn(o, k) ? o[k] : undefined;

/**
 * Memory scope: the identifiers used to scope memory operations. Uses the scope registry, so
 * custom scope types keep their identifiers in `customIdentifiers`.
 */
export class MemoryScope {
  userId: string | null;
  agentId: string | null;
  conversationId: string | null;
  customIdentifiers: Record<string, string>;

  constructor(init: MemoryScopeInit = {}) {
    this.userId = init.userId ?? null;
    this.agentId = init.agentId ?? null;
    this.conversationId = init.conversationId ?? null;
    this.customIdentifiers = init.customIdentifiers ?? {};
  }

  /** A shared scope (`agent_id = "shared"`). */
  static shared(): MemoryScope {
    return new MemoryScope({ agentId: "shared" });
  }

  static user(userId: string): MemoryScope {
    if (!truthy(userId)) throw new Error("user_id is required for user scope");
    return new MemoryScope({ userId });
  }

  static agent(agentId: string): MemoryScope {
    if (!truthy(agentId)) throw new Error("agent_id is required for agent scope");
    return new MemoryScope({ agentId });
  }

  static conversation(conversationId: string): MemoryScope {
    if (!truthy(conversationId)) {
      throw new Error("conversation_id is required for conversation scope");
    }
    return new MemoryScope({ conversationId });
  }

  /**
   * Create a scope from an isolation mode using the scope registry (the recommended factory).
   * Throws (Python ValueError) when the mode is unknown or its required identifier is missing.
   */
  static fromIsolationMode(
    mode: MemoryIsolationLevel | string,
    ids: ScopeIdentifiers = {},
  ): MemoryScope {
    const def = getScopeDefinition(mode);
    const userId = ids.userId ?? null;
    const agentId = ids.agentId ?? null;
    const conversationId = ids.conversationId ?? null;
    const all: Record<string, unknown> = {
      user_id: userId,
      agent_id: agentId,
      conversation_id: conversationId,
      ...ids.customIds,
    };

    // Shared-like scopes short-circuit before any validation.
    if (truthy(def.defaultIdentifier)) {
      const d = def.defaultIdentifier as Record<string, string>;
      return new MemoryScope({
        userId: own(d, "user_id") as string | undefined,
        agentId: own(d, "agent_id") as string | undefined,
        conversationId: own(d, "conversation_id") as string | undefined,
        customIdentifiers: Object.fromEntries(Object.entries(d).filter(([k]) => !isBuiltin(k))),
      });
    }

    const field = def.requiredField;
    if (field && !truthy(own(all, field))) {
      throw new Error(
        `'${field}' is required for '${mode}' isolation mode. Provide ${field} parameter.`,
      );
    }

    if (mode === "shared") return MemoryScope.shared();
    if (mode === "user" && truthy(userId)) return MemoryScope.user(userId as string);
    if (mode === "agent" && truthy(agentId)) return MemoryScope.agent(agentId as string);
    if (mode === "conversation" && truthy(conversationId)) {
      return MemoryScope.conversation(conversationId as string);
    }
    // Custom scope: keep only its required field.
    if (!field) return new MemoryScope();
    const value = own(all, field) as string;
    if (field === "user_id") return new MemoryScope({ userId: value });
    if (field === "agent_id") return new MemoryScope({ agentId: value });
    if (field === "conversation_id") return new MemoryScope({ conversationId: value });
    return new MemoryScope({ customIdentifiers: { [field]: value } });
  }

  /** Create a scope holding every given identifier. */
  static fromIdentifiers(ids: ScopeIdentifiers = {}): MemoryScope {
    return new MemoryScope({
      userId: ids.userId ?? null,
      agentId: ids.agentId ?? null,
      conversationId: ids.conversationId ?? null,
      customIdentifiers: ids.customIds ?? {},
    });
  }

  /** Identifiers for providers (snake_case keys): truthy built-ins, then every custom one. */
  toIdentifiers(): Record<string, string> {
    const out: Record<string, string> = {};
    if (truthy(this.userId)) out.user_id = this.userId as string;
    if (truthy(this.agentId)) out.agent_id = this.agentId as string;
    if (truthy(this.conversationId)) out.conversation_id = this.conversationId as string;
    return Object.assign(out, this.customIdentifiers);
  }

  /** All scope fields (snake_case keys). */
  toDict(): Record<string, unknown> {
    return {
      user_id: this.userId,
      agent_id: this.agentId,
      conversation_id: this.conversationId,
      custom_identifiers: this.customIdentifiers,
    };
  }

  /** Python `getattr(self, field, None)`, falling back to the custom identifiers when None. */
  #lookup(field: string): unknown {
    const builtin =
      field === "user_id"
        ? this.userId
        : field === "agent_id"
          ? this.agentId
          : field === "conversation_id"
            ? this.conversationId
            : null;
    return builtin ?? own(this.customIdentifiers, field);
  }

  /** The single identifier a mode keys on; throws (Python ValueError) when it is missing. */
  getPrimaryIdentifier(mode: MemoryIsolationLevel | string): Record<string, string> {
    const def = getScopeDefinition(mode);
    if (truthy(def.defaultIdentifier)) return { ...def.defaultIdentifier };
    const field = def.requiredField;
    if (!field) return {};
    const value = this.#lookup(field);
    if (!truthy(value)) throw new Error(`'${field}' is required for '${mode}' mode`);
    return { [field]: value as string };
  }

  /** Scope information as metadata, every key prefixed with `_`. */
  toMetadata(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (truthy(this.userId)) out._user_id = this.userId;
    if (truthy(this.agentId)) out._agent_id = this.agentId;
    if (truthy(this.conversationId)) out._conversation_id = this.conversationId;
    for (const [k, v] of Object.entries(this.customIdentifiers)) out[`_${k}`] = v;
    return out;
  }

  /** `[isValid, errorMessage]` for the identifiers a mode requires. */
  validateForMode(mode: MemoryIsolationLevel | string): [boolean, string | null] {
    let def: ScopeDefinition;
    try {
      def = getScopeDefinition(mode);
    } catch (e) {
      return [false, (e as Error).message];
    }
    if (truthy(def.defaultIdentifier) || !def.requiredField) return [true, null];
    if (!truthy(this.#lookup(def.requiredField))) {
      return [false, `'${def.requiredField}' is required for '${mode}' isolation mode`];
    }
    return [true, null];
  }

  /** True when every identifier is missing or empty. */
  isEmpty(): boolean {
    return (
      !truthy(this.userId) &&
      !truthy(this.agentId) &&
      !truthy(this.conversationId) &&
      !truthy(this.customIdentifiers)
    );
  }

  /** Python `__repr__`, e.g. `MemoryScope(user_id='u1')` (also what `util.inspect` shows). */
  repr(): string {
    const parts: string[] = [];
    if (truthy(this.userId)) parts.push(`user_id=${pyRepr(this.userId)}`);
    if (truthy(this.agentId)) parts.push(`agent_id=${pyRepr(this.agentId)}`);
    if (truthy(this.conversationId)) parts.push(`conversation_id=${pyRepr(this.conversationId)}`);
    for (const [k, v] of Object.entries(this.customIdentifiers)) parts.push(`${k}=${pyRepr(v)}`);
    return `MemoryScope(${parts.length > 0 ? parts.join(", ") : "empty"})`;
  }

  /** Python `__str__`, e.g. `MemoryScope({'user_id': 'u1'})`. */
  toString(): string {
    const ids = this.toIdentifiers();
    return Object.keys(ids).length === 0 ? "MemoryScope(empty)" : `MemoryScope(${pyRepr(ids)})`;
  }
}

Object.defineProperty(MemoryScope.prototype, Symbol.for("nodejs.util.inspect.custom"), {
  value(this: MemoryScope): string {
    return this.repr();
  },
});
