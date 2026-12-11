// Ported from tests/unit/llm/test_headroom_seam.py @ continuum 2.1.0 (fa2f7de)
//
// Headroom compression wired into LLMClient.chat()/chatStream(): off by default (the compressor is
// never built), the provider receives the compressor's output, and Headroom runs before the
// summarizer. `internals.getHeadroomCompressor` stands in for the patched get_headroom_compressor.
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it, vi } from "vitest";
import { type HeadroomCompressorLike, internals, LLMClient } from "../../src/client.js";
import { CompressionResult, type ProgressiveContextManager } from "../../src/index.js";
import { fakeProvider, makeResponse, useProvider } from "./client-fakes.js";

const COMPRESSED_SENTINEL = [{ role: "user", content: "compressed!" }];
const hi = [{ role: "user" as const, content: "hi" }];

function stubCompressor() {
  const apply = vi.fn<HeadroomCompressorLike["apply"]>(async () => COMPRESSED_SENTINEL);
  vi.spyOn(internals, "getHeadroomCompressor").mockResolvedValue({ apply });
  return apply;
}

describe("TestChatSeam", () => {
  it("test_disabled_by_default_provider_gets_original", async () => {
    overrideSettings({ contextManagementEnabled: false, headroomEnabled: false });
    const provider = fakeProvider(makeResponse({ content: "ok", model: "gpt-4o" }));
    useProvider(provider);
    const getCompressor = vi.spyOn(internals, "getHeadroomCompressor");
    await new LLMClient({ enableLangfuse: false }).chat(hi, { autoSession: false });
    expect(getCompressor).not.toHaveBeenCalled();
    expect(provider.acomplete.mock.calls[0]?.[0]).toEqual([{ role: "user", content: "hi" }]);
  });

  it("test_enabled_provider_gets_compressed_list", async () => {
    overrideSettings({ contextManagementEnabled: false, headroomEnabled: true });
    const provider = fakeProvider(makeResponse({ content: "ok", model: "gpt-4o" }));
    useProvider(provider);
    const apply = stubCompressor();
    await new LLMClient({ enableLangfuse: false }).chat(hi, { autoSession: false });
    expect(apply).toHaveBeenCalledOnce();
    const [appliedMessages, appliedModel] = apply.mock.calls[0] ?? [];
    expect(appliedMessages).toEqual([{ role: "user", content: "hi" }]);
    expect(appliedModel).toBeTruthy();
    expect(provider.acomplete.mock.calls[0]?.[0]).toEqual(COMPRESSED_SENTINEL);
  });

  it("test_headroom_runs_before_summarizer", async () => {
    overrideSettings({ contextManagementEnabled: true, headroomEnabled: true });
    useProvider(fakeProvider(makeResponse({ content: "ok", model: "gpt-4o" })));
    stubCompressor();
    const seen: { messages?: unknown } = {};
    const stubManager = {
      config: { enabled: true },
      async compressIfNeeded(messages: Record<string, unknown>[]) {
        seen.messages = messages;
        return [
          messages,
          new CompressionResult({
            originalTokenCount: 0,
            compressedTokenCount: 0,
            messagesBefore: 1,
            messagesAfter: 1,
            wasCompressed: false,
            strategyUsed: "none",
            compressionRatio: 1,
            latencyMs: 0,
          }),
        ];
      },
    } as unknown as ProgressiveContextManager;
    vi.spyOn(internals, "getProgressiveContextManager").mockReturnValue(stubManager);
    await new LLMClient({ enableLangfuse: false }).chat(hi, { autoSession: false });
    expect(seen.messages).toEqual(COMPRESSED_SENTINEL);
  });
});

describe("TestChatStreamSeam", () => {
  it("test_stream_enabled_provider_gets_compressed_list", async () => {
    overrideSettings({ contextManagementEnabled: false, headroomEnabled: true });
    const provider = fakeProvider();
    useProvider(provider);
    stubCompressor();
    for await (const _ of new LLMClient({ enableLangfuse: false }).chatStream(hi)) {
      // drained
    }
    expect(provider.astream.mock.calls[0]?.[0]).toEqual(COMPRESSED_SENTINEL);
  });
});
