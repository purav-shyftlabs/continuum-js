// Side-effect module: registers the OpenAI-family built-ins exactly as Python does at import
// (`gemini/`, `google/`, the OpenAI default) and the Smart Gateway factory.
// The Anthropic prefixes come from `@shyftlabs/continuum-llm-anthropic/register`.
import {
  markBuiltinPrefix,
  registerDefaultProvider,
  registerGatewayFactory,
  registerProvider,
} from "@shyftlabs/continuum-llm";
import { makeGateway, makeGemini, makeOpenai } from "./factories.js";

for (const prefix of ["gemini/", "google/"]) {
  registerProvider(prefix, makeGemini);
  markBuiltinPrefix(prefix);
}
registerDefaultProvider(makeOpenai);
registerGatewayFactory(makeGateway);
