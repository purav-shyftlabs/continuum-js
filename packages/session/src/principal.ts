// Port of continuum/session/principal.py: the verified caller identity, bound in async context.
//
// Deliberately not a function argument: session data is reached through more than one door
// (AgentRunner.run, LLMClient.achat), so the application binds it once at its trust boundary and
// every layer below inherits it. It is a separate variable from the telemetry user id
// (`_userIdVar`), which is filled from caller-supplied arguments and must never grant access.
import { ContextVar, type Token } from "@shyftlabs/continuum-core";

const principalVar = new ContextVar<string | null>("continuum_session_principal", {
  default: null,
});

/** The identity bound for the current execution context; null means none was asserted. */
export function getPrincipal(): string | null {
  return principalVar.get();
}

/**
 * Bind a principal for the rest of the current context and return a token for `resetPrincipal`.
 * Prefer `bindPrincipal`: for middleware with separate before/after hooks, wrap `next()` with it.
 * Always call `resetPrincipal` in `finally`: on Node 22 an unreset value stays on the keep-alive
 * socket and reaches its next request.
 */
export function setPrincipal(principal: string | null): Token<string | null> {
  return principalVar.set(principal);
}

/** Restore the principal that was bound before `token` was issued. */
export function resetPrincipal(token: Token<string | null>): void {
  principalVar.reset(token);
}

/**
 * Run `fn` with `principal` bound (Python `with bind_principal(p):`). The previous value is back
 * when `fn` returns or throws, and concurrent calls never observe each other's principal.
 */
export function bindPrincipal<R>(principal: string | null, fn: () => R): R {
  return principalVar.run(principal, fn);
}
