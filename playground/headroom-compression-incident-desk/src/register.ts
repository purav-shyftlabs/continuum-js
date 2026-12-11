// Side-effect imports for the runnable entry points (web, live scripts): the container and the
// OpenAI provider (the default model is gpt-4o-mini). agent.ts does not import this, so tests
// load the agent without the provider SDK.
import "@shyftlabs/continuum-runtime";
import "@shyftlabs/continuum-llm-openai/register";
import "../../_shared/providers.ts";
