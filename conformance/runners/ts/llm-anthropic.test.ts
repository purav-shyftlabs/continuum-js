// llm-anthropic conformance: the cases in fixtures/llm-anthropic against @shyftlabs/continuum-llm-anthropic's
// message split and request builder (spec 03 section 3.7).
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { AnthropicProvider } from "@shyftlabs/continuum-llm-anthropic";
import { defineArea } from "./cases.js";

interface ConfigInput {
  model: string;
  temperature: number | null;
  max_tokens: number | null;
  top_p: number | null;
  stop: string | string[] | null;
  timeout: number;
  response_format: Record<string, unknown> | null;
  json_mode: boolean;
}

const config = (c: ConfigInput): LLMConfig =>
  new LLMConfig({
    model: c.model,
    temperature: c.temperature,
    maxTokens: c.max_tokens,
    topP: c.top_p,
    stop: c.stop,
    timeout: c.timeout,
    responseFormat: c.response_format,
    jsonMode: c.json_mode,
  });

/** Expose the Python class name, so the runner also checks the error type. */
function pyErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e as Error, { pyName: (e as Error).name });
  }
}

defineArea("llm-anthropic", {
  "split-messages": (i) =>
    pyErrors(() => {
      const [system, messages] = new AnthropicProvider({ apiKey: "sk-test" }).splitMessages(
        structuredClone(i.messages),
      );
      return { system, messages };
    }),
  request: (i) => {
    AnthropicProvider.tempUnsupported.clear();
    const provider = new AnthropicProvider({ apiKey: "sk-test" });
    if (i.learned) AnthropicProvider.tempUnsupported.add(provider.normalizeModel(i.config.model));
    try {
      return pyErrors(() =>
        provider.buildKwargs(
          structuredClone(i.messages),
          config(i.config),
          i.tools,
          i.tool_choice,
          {
            enforceSchema: i.enforce_schema,
          },
        ),
      );
    } finally {
      AnthropicProvider.tempUnsupported.clear();
    }
  },
});
