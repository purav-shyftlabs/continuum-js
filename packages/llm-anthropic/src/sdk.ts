// TS-only: @anthropic-ai/sdk is loaded when the first Anthropic provider is built, not when this
// package is imported, so a process that only calls OpenAI (the umbrella package registers both)
// does not pay the SDK's load time. Where the runtime cannot load synchronously (see `requireSync`)
// the import starts on load, as before.
import type Anthropic from "@anthropic-ai/sdk";
import { canRequireSync, requireSync } from "@shyftlabs/continuum-core";

/** The SDK's default export: the client class, with the error classes as statics. */
export type AnthropicSdk = typeof Anthropic;

let sdk: AnthropicSdk | undefined;

if (!canRequireSync(import.meta.url)) {
  void import("@anthropic-ai/sdk").then(
    (m) => {
      sdk ??= m.default;
    },
    () => undefined,
  );
}

/** The loaded SDK, loading it now if needed; throws if `@anthropic-ai/sdk` is not installed. */
export function anthropicSdk(): AnthropicSdk {
  if (sdk) return sdk;
  const m = requireSync<AnthropicSdk & { default?: AnthropicSdk }>(
    "@anthropic-ai/sdk",
    import.meta.url,
  );
  sdk = m ? (m.default ?? m) : undefined;
  if (!sdk) {
    throw new Error(
      "@anthropic-ai/sdk is not available: install the optional peer '@anthropic-ai/sdk'.",
    );
  }
  return sdk;
}

/** The SDK if it is already loaded (no error can come from an SDK that was never loaded). */
export function loadedAnthropicSdk(): AnthropicSdk | undefined {
  return sdk;
}

/**
 * The SDK, loading it now if needed. Where the synchronous load cannot reach it (a bundled app, such
 * as Next.js, or a deploy that ships only the files an import names) this imports it by name, which
 * bundlers and deploy tracers follow. Rejects if `@anthropic-ai/sdk` is not installed.
 */
export async function loadAnthropicSdk(): Promise<AnthropicSdk> {
  if (sdk) return sdk;
  try {
    return anthropicSdk();
  } catch {
    const m = await import("@anthropic-ai/sdk");
    sdk ??= m.default;
    return sdk;
  }
}
