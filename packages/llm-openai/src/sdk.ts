// TS-only: openai is loaded when the first OpenAI or Gemini provider is built, not when this
// package is imported, so a process that only imports the SDK, or only calls Anthropic,
// does not pay the SDK's load time. Where the runtime cannot load synchronously (see `requireSync`)
// the import starts on load, as before.

import { canRequireSync, requireSync } from "@shyftlabs/continuum-core";
import type OpenAI from "openai";

/** The SDK's default export: the client class, with the error classes as statics. */
export type OpenAISdk = typeof OpenAI;

let sdk: OpenAISdk | undefined;

if (!canRequireSync(import.meta.url)) {
  void import("openai").then(
    (m) => {
      sdk ??= m.default;
    },
    () => undefined,
  );
}

/** The loaded SDK, loading it now if needed; throws if `openai` is not installed. */
export function openaiSdk(): OpenAISdk {
  if (sdk) return sdk;
  const m = requireSync<OpenAISdk & { default?: OpenAISdk }>("openai", import.meta.url);
  sdk = m ? (m.default ?? m) : undefined;
  if (!sdk) {
    throw new Error("openai is not available: install the optional peer 'openai'.");
  }
  return sdk;
}

/** The SDK if it is already loaded (no error can come from an SDK that was never loaded). */
export function loadedOpenaiSdk(): OpenAISdk | undefined {
  return sdk;
}
