// Provider cassettes (spec 08 section 3.5). Each cassette in conformance/cassettes/providers was
// recorded by the REAL Python provider for one generated scenario (record_providers.py). Replayed
// offline through the TS provider's injectable fetch, the TS request must canonicalise to the
// recorded body (strict match: a mismatch fails with a body diff) and the parsed result must equal
// Python's LLMResponse / StreamChunk sequence.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { LLMConfig, type LLMConfigInit, type ProviderLike } from "@shyftlabs/continuum-llm";
import { GatewayProvider, GeminiProvider, OpenAIProvider } from "@shyftlabs/continuum-llm-openai";
import { describe, expect, it } from "vitest";
import {
  CASSETTE_DIR,
  type Cassette,
  cassette,
  type FetchLike,
} from "../../../packages/test-utils/src/cassette.ts";

interface Call {
  provider: "openai" | "anthropic" | "gemini" | "gateway";
  provider_options: { gateway_url?: string; router_mode?: string | null };
  kind: "acomplete" | "astream";
  messages: Record<string, unknown>[];
  config: Record<string, unknown>;
  tools: Record<string, unknown>[] | null;
  tool_choice: string | Record<string, unknown> | null;
  expected: unknown;
}

const KEY = "cassette-placeholder-key";
const ANTHROPIC_SRC = new URL("../../../packages/llm-anthropic/src/index.ts", import.meta.url);
const camel = (k: string) => k.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

async function makeProvider(call: Call, fetch: FetchLike): Promise<ProviderLike> {
  switch (call.provider) {
    case "openai":
      return new OpenAIProvider({ apiKey: KEY, maxRetries: 0, fetch });
    case "gemini":
      return new GeminiProvider({ apiKey: KEY, maxRetries: 0, fetch });
    case "gateway":
      return new GatewayProvider({
        gatewayUrl: call.provider_options.gateway_url as string,
        apiKey: KEY,
        routerMode: call.provider_options.router_mode ?? null,
        maxRetries: 0,
        fetch,
      });
    case "anthropic": {
      // 03-WP5 owns @shyftlabs/continuum-llm-anthropic; imported by path until it is a conformance dependency.
      const mod = await import(/* @vite-ignore */ pathToFileURL(ANTHROPIC_SRC.pathname).href);
      return new mod.AnthropicProvider({ apiKey: KEY, maxRetries: 0, fetch }) as ProviderLike;
    }
  }
}

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

async function run(call: Call, fetch: FetchLike): Promise<unknown> {
  const provider = await makeProvider(call, fetch);
  const init = Object.fromEntries(Object.entries(call.config).map(([k, v]) => [camel(k), v]));
  const config = new LLMConfig(init as LLMConfigInit);
  if (call.kind === "acomplete") {
    const { raw_response: _raw, ...res } = await provider.acomplete(
      call.messages,
      config,
      call.tools,
      call.tool_choice,
    );
    return plain(res);
  }
  const chunks: unknown[] = [];
  for await (const c of provider.astream(call.messages, config, call.tools, call.tool_choice))
    chunks.push(plain(c));
  return chunks;
}

const dir = `${CASSETTE_DIR}/providers`;
const names = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => `providers/${f.slice(0, -5)}`)
      .sort()
  : [];
const load = (name: string) =>
  JSON.parse(readFileSync(`${CASSETTE_DIR}/${name}.json`, "utf8")) as Cassette & { call: Call };

describe("provider cassettes", () => {
  it("covers all four providers", () => {
    const providers = new Set(names.map((n) => load(n).call.provider));
    expect([...providers].sort()).toEqual(["anthropic", "gateway", "gemini", "openai"]);
  });

  for (const name of names) {
    const { call } = load(name);
    const pending = call.provider === "anthropic" && !existsSync(ANTHROPIC_SRC);
    // Anthropic replays once 03-WP5 lands packages/llm-anthropic.
    it.skipIf(pending)(`${name} replays to Python's result`, async () => {
      const fetch = cassette(name, { mode: "replay" });
      expect(await run(call, fetch)).toEqual(call.expected);
      expect(fetch.unused()).toBe(0);
    });
  }
});
