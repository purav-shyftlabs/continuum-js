import type { TestContext } from "vitest";

/** True when any live LLM provider key is set (Python `skip_if_no_api_key`). */
export const hasLlmKey = (): boolean =>
  ["OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"].some((k) => process.env[k]);

const API_ERROR = /expired|api_key_invalid|invalid_argument|api key|renew/i;

/** Text of an error and every error it chains to (`cause`, and `errors[]` of an AggregateError). */
export function chainText(e: unknown, seen: Set<unknown> = new Set()): string {
  if (seen.has(e)) return "";
  seen.add(e);
  if (!(e instanceof Error)) return String(e);
  const parts = [e.message];
  if (e.cause !== undefined) parts.push(chainText(e.cause, seen));
  if (e instanceof AggregateError) for (const inner of e.errors) parts.push(chainText(inner, seen));
  return parts.join("\n");
}

/** Skip (instead of fail) a live test whose provider rejected the credentials (`@skip_on_api_error`). */
export function skipOnApiError<C extends TestContext>(
  fn: (ctx: C) => unknown,
): (ctx: C) => Promise<void> {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (e) {
      if (API_ERROR.test(chainText(e))) {
        ctx.skip(`API key issue (skipped): ${e instanceof Error ? e.name : typeof e}`);
      }
      throw e;
    }
  };
}
