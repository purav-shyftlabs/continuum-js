// Type-only structural stand-ins for the agent group's classes. Nothing here has behaviour.
// Replace each with `import type { ... } from "@shyftlabs/continuum-agent"` when its owner lands.

/** Structural `BaseAgent` (owner: 01-WP2). The registry only needs the name. */
export interface BaseAgent {
  readonly name: string;
}

/** Structural `TokenUsage` (owner: 01-WP2); values may be null, as in Python. */
export interface TokenUsageLike {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
}

/** Structural `AgentResponse`, the fields `AgentActivityResult.fromAgentResponse` reads (owner: 01-WP2). */
export interface AgentResponseLike {
  content?: string | null;
  status: unknown;
  structured_output?: Record<string, unknown> | null;
  usage?: TokenUsageLike | null;
  agents_used?: readonly string[] | null;
  error?: string | null;
}

/** The camelCase `AgentResponse` fields `run_agent_activity` reads (owner: 01-WP2). */
export interface AgentRunResponse {
  content: string;
  status: unknown;
  structuredOutput?: unknown;
  usage?: {
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
  } | null;
  agentsUsed?: readonly string[] | null;
  error?: string | null;
}

/** Structural `AgentRunner` (owner: 01-WP6): `run(agent, input, options)` as `run_agent_activity` calls it. */
export interface AgentRunner {
  run(
    agent: BaseAgent,
    input: string,
    options?: {
      sessionId?: string | null;
      userId?: string | null;
      metadata?: Record<string, unknown> | null;
      tags?: string[] | null;
    },
  ): Promise<AgentRunResponse>;
}
