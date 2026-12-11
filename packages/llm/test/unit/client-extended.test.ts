// Ported from tests/unit/llm/test_client_extended.py @ continuum 2.1.0 (fa2f7de)
//
// chat_stream_sync is dropped (spec 03 §4.2); its test drives the deprecated stream() alias.
import { captureLogs, LEVELS } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LLMClient } from "../../src/client.js";
import { LLMRateLimiter } from "../../src/client-support.js";
import { LLMConfig } from "../../src/config.js";
import { defineOutputSchema } from "../../src/structured-output.js";
import type { StreamChunk } from "../../src/types.js";
import { fakeProvider, makeResponse, useProvider } from "./client-fakes.js";

const client = () => new LLMClient({ enableLangfuse: false });

describe("TestLLMClientSetup", () => {
  it("test_client_initializes_with_providers", () => {
    expect(client().defaultConfig).toBeInstanceOf(LLMConfig);
  });

  it("test_json_mode_pydantic_log", () => {
    const logs = captureLogs({ logger: "continuum.llm.client" });
    const MyModel = defineOutputSchema("MyModel", z.object({ name: z.string() }));
    client().logJsonModeStatus(new LLMConfig({ responseFormat: MyModel, model: "m" }));
    expect(logs.text()).toEqual(["JSON mode active: schema for model m"]);
  });

  it("test_validate_json_response_array", () => {
    const logs = captureLogs({ logger: "continuum.llm.client", level: LEVELS.WARNING });
    fc.assert(
      fc.property(fc.array(fc.jsonValue()), (arr) => {
        client().validateJsonResponse(JSON.stringify(arr), new LLMConfig({ jsonMode: true }));
      }),
      { numRuns: 30 },
    );
    expect(logs.records).toHaveLength(0);
  });

  it("test_validate_json_response_invalid", () => {
    const logs = captureLogs({ logger: "continuum.llm.client", level: LEVELS.WARNING });
    client().validateJsonResponse("{invalid", new LLMConfig({ jsonMode: true }));
    expect(logs.records).toHaveLength(1);
  });

  it("test_validate_json_response_no_format", () => {
    const logs = captureLogs({ logger: "continuum.llm.client", level: LEVELS.WARNING });
    fc.assert(
      fc.property(fc.string(), (text) => {
        client().validateJsonResponse(text, new LLMConfig({ jsonMode: false }));
      }),
      { numRuns: 30 },
    );
    expect(logs.records).toHaveLength(0);
  });
});

describe("TestLLMClientSyncStream", () => {
  it("test_chat_stream_sync", async () => {
    const chunks: StreamChunk[] = [
      {
        id: "c1",
        model: "gpt-4",
        content: "Hello",
        role: null,
        tool_calls: null,
        finish_reason: null,
        is_finished: false,
      },
      {
        id: "c2",
        model: "gpt-4",
        content: " world",
        role: null,
        tool_calls: null,
        finish_reason: "stop",
        is_finished: true,
      },
    ];
    const provider = fakeProvider(makeResponse(), chunks);
    useProvider(provider);
    const out: StreamChunk[] = [];
    for await (const chunk of client().stream([{ role: "user", content: "hi" }])) out.push(chunk);
    expect(out).toEqual(chunks);
    expect(provider.astream).toHaveBeenCalledOnce();
  });
});

describe("TestLLMRateLimiter", () => {
  it("test_rate_limiter_acquire", async () => {
    const rl = new LLMRateLimiter(60);
    await rl.acquire();
    expect(rl.tokens).toBeLessThan(60);
  });

  it("test_rate_limiter_multiple_acquires", async () => {
    const rl = new LLMRateLimiter(1000);
    for (let i = 0; i < 5; i++) await rl.acquire();
    expect(rl.tokens).toBeLessThan(1000);
  });
});
