// TS-only helpers for the LLMClient tests: a fake provider and the seams Python tests patch.
import type { ISessionClient } from "@shyftlabs/continuum-core";
import { type MockInstance, vi } from "vitest";
import { internals } from "../../src/client.js";
import type { ProviderLike } from "../../src/providers/base.js";
import { LLMResponse, type StreamChunk } from "../../src/types.js";

/** An LLMResponse with Python's test defaults (`_make_llm_response`). */
export function makeResponse(overrides: Partial<LLMResponse> = {}): LLMResponse {
  return LLMResponse.parse({
    model: "gpt-4",
    content: "Hello!",
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ...overrides,
  });
}

export interface FakeProvider extends ProviderLike {
  acomplete: ReturnType<typeof vi.fn<ProviderLike["acomplete"]>>;
  astream: ReturnType<typeof vi.fn<ProviderLike["astream"]>>;
}

/** A provider whose acomplete resolves to `response` and whose astream yields `chunks`. */
export function fakeProvider(
  response: LLMResponse = makeResponse(),
  chunks: StreamChunk[] = [],
): FakeProvider {
  return {
    acomplete: vi.fn<ProviderLike["acomplete"]>(async () => response),
    astream: vi.fn<ProviderLike["astream"]>(async function* () {
      yield* chunks;
    }),
  };
}

/** `patch("continuum.llm.client.get_provider", return_value=provider)`. */
export function useProvider(provider: ProviderLike): MockInstance<typeof internals.getProvider> {
  return vi.spyOn(internals, "getProvider").mockReturnValue(provider);
}

/** A session client double recording calls (`AsyncMock` session client). */
export function fakeSessionClient(
  history: unknown[] = [],
  isEnabled = true,
): ISessionClient & {
  getConversationHistory: ReturnType<typeof vi.fn<ISessionClient["getConversationHistory"]>>;
  addMessage: ReturnType<typeof vi.fn<ISessionClient["addMessage"]>>;
} {
  return {
    isEnabled,
    getConversationHistory: vi.fn<ISessionClient["getConversationHistory"]>(async () => history),
    addMessage: vi.fn<ISessionClient["addMessage"]>(async () => undefined),
  };
}

/** `monkeypatch.setattr("continuum.core.container.get_container", ...)` for the session client. */
export function useSessionClient(client: ISessionClient): void {
  vi.spyOn(internals, "getSessionClient").mockReturnValue(client);
}
