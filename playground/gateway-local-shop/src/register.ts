// Side-effect imports for the runnable entry points (web, cli, context demo, live scripts): the
// container, the LLM providers, the Redis session provider and the mem0 memory provider. agent.ts
// does not import this, so tests load the agent without the optional provider SDKs.
import "@continuum/runtime";
import "@continuum/llm-openai/register";
import "@continuum/llm-anthropic/register";
import "@continuum/session-redis";
import "@continuum/memory-mem0";
