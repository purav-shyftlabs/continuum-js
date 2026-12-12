// Same fix as @shyftlabs/continuum-llm-openai openai-common.ts (the SDKs share the Stainless core and its bugs).
import type Anthropic from "@anthropic-ai/sdk";
import { flushSseEvents, patchSdkTransport } from "@shyftlabs/continuum-llm";
import { anthropicSdk } from "./sdk.js";

/** Re-exported for the SSE tests; the fix lives in `@shyftlabs/continuum-llm`. */
export { flushSseEvents };

/**
 * Install the SDK transport fixes on an Anthropic client (`patchSdkTransport`): compact JSON bodies,
 * SSE events delivered as they arrive, and a dropped or silent stream failing as the SDK's
 * APIConnectionError / APIConnectionTimeoutError (Python's httpx semantics).
 */
export function flushSseOn(client: Anthropic): void {
  const sdk = anthropicSdk();
  patchSdkTransport(client, {
    connection: (cause) => new sdk.APIConnectionError({ cause: cause as Error }),
    timeout: () => new sdk.APIConnectionTimeoutError(),
  });
}
