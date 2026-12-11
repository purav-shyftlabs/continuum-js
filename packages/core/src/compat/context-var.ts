// `contextvars.ContextVar` over one AsyncLocalStorage (spec 03 section 4.1). Runtimes without
// AsyncLocalStorage (browsers) get a synchronous stack that is not safe across concurrent awaits.

/** A context: a context identity (for token checks) plus the variable values. */
interface Store {
  readonly ctx: object;
  readonly values: Map<symbol, unknown>;
}

interface Als {
  getStore(): Store | undefined;
  run<R>(store: Store, fn: () => R): R;
  enterWith(store: Store): void;
}

interface AlsGlobals {
  AsyncLocalStorage?: new () => Als;
  process?: {
    getBuiltinModule?: (id: string) => { AsyncLocalStorage?: new () => Als } | undefined;
  };
}

function createAls(): Als {
  const g = globalThis as AlsGlobals;
  let Ctor: (new () => Als) | undefined;
  try {
    // getBuiltinModule keeps this file free of static Node imports (Node >= 22.3, Bun, Deno).
    Ctor = g.process?.getBuiltinModule?.("node:async_hooks")?.AsyncLocalStorage;
  } catch {
    Ctor = undefined;
  }
  Ctor ??= g.AsyncLocalStorage;
  if (Ctor) return new Ctor();
  let current: Store | undefined;
  let warned = false;
  const warn = (): void => {
    if (warned) return;
    warned = true;
    console.warn(
      "continuum: AsyncLocalStorage is unavailable; ContextVar is not isolated across concurrent async work.",
    );
  };
  return {
    getStore: () => current,
    run(store, fn) {
      warn();
      const prev = current;
      current = store;
      try {
        return fn();
      } finally {
        current = prev;
      }
    },
    enterWith(store) {
      warn();
      current = store;
    },
  };
}

const als: Als = createAls();
const MISSING: unique symbol = Symbol("MISSING");

/** Raised by `ContextVar.reset` for a token from another context or one already used. */
export class ContextVarTokenError extends Error {
  static {
    ContextVarTokenError.prototype.name = "ContextVarTokenError";
  }
}

/** Raised by `ContextVar.get` when the variable has no value and no default. */
export class LookupError extends Error {
  static {
    LookupError.prototype.name = "LookupError";
  }
}

/** Returned by `ContextVar.set`; pass it to `reset` to restore the previous value. */
export class Token<T> {
  /** @internal */ used = false;
  constructor(
    readonly variable: ContextVar<T>,
    /** @internal */ readonly ctx: object,
    /** @internal */ readonly prev: unknown,
    // Structural type, not `Store`: typedoc still documents this member and would need `Store` exported.
    /** @internal */ readonly store: { readonly values: Map<symbol, unknown> },
  ) {}
}

function withValue(key: symbol, value: unknown, ctx?: object): Store {
  const cur = als.getStore();
  const values = new Map(cur?.values);
  if (value === MISSING) values.delete(key);
  else values.set(key, value);
  return { ctx: ctx ?? cur?.ctx ?? {}, values };
}

/** A context-local variable: `run(value, fn)` scopes a value; `set`/`reset` mirror Python. */
export class ContextVar<T> {
  readonly name: string;
  readonly #key: symbol;
  readonly #default: T | typeof MISSING;

  constructor(name: string, options?: { default: T }) {
    this.name = name;
    this.#key = Symbol(name);
    this.#default = options && "default" in options ? options.default : MISSING;
  }

  /** The current value, else the default; throws `LookupError` when neither exists. */
  get(): T {
    const values = als.getStore()?.values;
    if (values?.has(this.#key)) return values.get(this.#key) as T;
    if (this.#default !== MISSING) return this.#default;
    throw new LookupError(this.name);
  }

  /** Runs `fn` with this variable set to `value` in a new child context. */
  run<R>(value: T, fn: () => R): R {
    return als.run(withValue(this.#key, value, {}), fn);
  }

  /** Sets the value for the rest of the current context and returns a token for `reset`. */
  set(value: T): Token<T> {
    const cur = als.getStore();
    const prev = cur?.values.has(this.#key) ? cur.values.get(this.#key) : MISSING;
    const next = withValue(this.#key, value);
    als.enterWith(next);
    return new Token(this, next.ctx, prev, next);
  }

  /** Restores the value from before `token`'s `set`. */
  reset(token: Token<T>): void {
    if (token.variable !== this)
      throw new ContextVarTokenError("Token was created by a different ContextVar");
    if (token.used) throw new ContextVarTokenError("Token has already been used once");
    if (als.getStore()?.ctx !== token.ctx)
      throw new ContextVarTokenError("Token was created in a different Context");
    token.used = true;
    // enterWith in `set` also lands on the async resource that was running then (on Node 22 a
    // keep-alive socket's resource, reused by its next request), which this continuation's
    // enterWith cannot reach: revert the store `set` made in place so nothing keeps the value.
    // Every `set` makes a fresh store, so this only touches contexts that inherited this `set`.
    if (token.prev === MISSING) token.store.values.delete(this.#key);
    else token.store.values.set(this.#key, token.prev);
    als.enterWith(withValue(this.#key, token.prev));
  }
}

/** `ContextVar(name, default=defaultValue)` (spec 06 section 4.1). */
export function createContextVar<T>(name: string, defaultValue: T): ContextVar<T> {
  return new ContextVar(name, { default: defaultValue });
}
