// Side-effect module: registers the Anthropic built-ins exactly as Python does at import
// (`claude/`, `anthropic/`, `claude-`). The OpenAI default comes from `@shyftlabs/continuum-llm-openai/register`.
import { markBuiltinPrefix, registerProvider } from "@shyftlabs/continuum-llm";
import { makeAnthropic } from "./factories.js";

for (const prefix of ["claude/", "anthropic/", "claude-"]) {
  registerProvider(prefix, makeAnthropic);
  markBuiltinPrefix(prefix);
}
