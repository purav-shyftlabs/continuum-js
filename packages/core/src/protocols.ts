// Port of continuum/protocols.py: DI protocols. Python's @runtime_checkable isinstance checks only
// that the members exist, so the guards below do the same.

/** Protocol for LLM clients. */
export interface ILLMClient {
  chat(messages: unknown[], options?: Record<string, unknown>): Promise<unknown>;
  chatStream(messages: unknown[], options?: Record<string, unknown>): AsyncIterable<unknown>;
  countTokens(messages: unknown[], model?: string | null): number;
}

/** Protocol for memory clients. */
export interface IMemoryClient {
  readonly isEnabled: boolean;
  search(query: string, options?: Record<string, unknown>): Promise<unknown>;
  add(messages: unknown, options?: Record<string, unknown>): Promise<unknown>;
}

/**
 * Protocol for System One classifier backends. A backend answers only the question kinds its
 * `capabilities` declare and raises `SystemOneCapabilityError` for any other; it returns raw
 * distributions and leaves validation to `continuum.system_one.classify`.
 */
export interface ISystemOneClassifier {
  /** Registry prefix, e.g. "jev". */
  name: string;
  model: string;
  capabilities: unknown;
  classify(state: unknown, questions: Record<string, unknown>): Promise<unknown>;
}

/** Protocol for session clients. */
export interface ISessionClient {
  readonly isEnabled: boolean;
  getConversationHistory(sessionId: string, options?: Record<string, unknown>): Promise<unknown[]>;
  addMessage(sessionId: string, message: unknown, options?: Record<string, unknown>): Promise<void>;
}

const has = (x: unknown, members: readonly string[], methods: readonly string[]): boolean =>
  typeof x === "object" &&
  x !== null &&
  members.every((m) => m in x) &&
  methods.every((m) => typeof (x as Record<string, unknown>)[m] === "function");

/** `isinstance(x, ILLMClient)`. */
export function isLLMClient(x: unknown): x is ILLMClient {
  return has(x, [], ["chat", "chatStream", "countTokens"]);
}

/** `isinstance(x, IMemoryClient)`. */
export function isMemoryClient(x: unknown): x is IMemoryClient {
  return has(x, ["isEnabled"], ["search", "add"]);
}

/** `isinstance(x, ISystemOneClassifier)`. */
export function isSystemOneClassifier(x: unknown): x is ISystemOneClassifier {
  return has(x, ["name", "model", "capabilities"], ["classify"]);
}

/** `isinstance(x, ISessionClient)`. */
export function isSessionClient(x: unknown): x is ISessionClient {
  return has(x, ["isEnabled"], ["getConversationHistory", "addMessage"]);
}
