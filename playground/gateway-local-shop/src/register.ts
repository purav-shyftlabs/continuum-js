// Side-effect imports for the runnable entry points (web, cli, context demo, live scripts): the
// container, the LLM providers, the Redis session provider and the mem0 memory provider. agent.ts
// does not import this, so tests load the agent without the optional provider SDKs.
import "@shyftlabs/continuum-runtime";
import "@shyftlabs/continuum-llm-openai/register";
import "@shyftlabs/continuum-llm-anthropic/register";
import "@shyftlabs/continuum-session-redis";
import "@shyftlabs/continuum-memory-mem0";
