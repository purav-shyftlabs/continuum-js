// llm-openai conformance: the cases in fixtures/llm-openai against @shyftlabs/continuum-llm-openai's request
// builders (OpenAI, Gemini, Smart Gateway) and timing-probe parsers.
import { LLMConfig } from "@shyftlabs/continuum-llm";
import {
  GatewayProvider,
  GeminiProvider,
  OpenAIProvider,
  timingProbe,
} from "@shyftlabs/continuum-llm-openai";
import { defineArea } from "./cases.js";

interface ConfigInput {
  model: string;
  temperature: number | null;
  max_tokens: number | null;
  top_p: number | null;
  frequency_penalty: number | null;
  presence_penalty: number | null;
  stop: string | string[] | null;
  seed: number | null;
  user: string | null;
  timeout: number;
  response_format: Record<string, unknown> | null;
  json_mode: boolean;
  extra_body: Record<string, unknown> | null;
}

const config = (c: ConfigInput): LLMConfig =>
  new LLMConfig({
    model: c.model,
    temperature: c.temperature,
    maxTokens: c.max_tokens,
    topP: c.top_p,
    frequencyPenalty: c.frequency_penalty,
    presencePenalty: c.presence_penalty,
    stop: c.stop,
    seed: c.seed,
    user: c.user,
    timeout: c.timeout,
    responseFormat: c.response_format,
    jsonMode: c.json_mode,
    extraBody: c.extra_body,
  });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

defineArea("llm-openai", {
  "request-openai": (i) => {
    const provider = new OpenAIProvider({ apiKey: "sk-test" });
    OpenAIProvider.unsupportedParams.clear();
    if (i.learned.length > 0) {
      OpenAIProvider.unsupportedParams.set(
        provider.normalizeModel(i.config.model),
        new Set(i.learned),
      );
    }
    try {
      return provider.buildKwargs(config(i.config), i.tools, i.tool_choice, {
        enforceSchema: i.enforce_schema,
      });
    } finally {
      OpenAIProvider.unsupportedParams.clear();
    }
  },
  "request-gemini": (i) =>
    new GeminiProvider({ apiKey: "sk-test" }).buildKwargs(config(i.config), i.tools, i.tool_choice),
  "request-gateway": (i) => {
    OpenAIProvider.unsupportedParams.clear();
    const gw = new GatewayProvider({
      gatewayUrl: "http://gw.test/v1",
      apiKey: "k",
      routerMode: i.router_mode,
    });
    return gw.buildKwargs(config(i.config), i.tools, i.tool_choice, {
      enforceSchema: i.enforce_schema,
    });
  },
  "timing-describe": (i) => timingProbe.describeRequest(i.body),
  "timing-parse": (i) => ({
    timing: timingProbe.parseTiming(i.timing_header),
    usage: timingProbe.parseUsage(parseJson(i.usage_body)),
    routing: timingProbe.parseRouting(new Headers(i.headers)),
  }),
});
