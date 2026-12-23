// Constructor and hook types of BaseAgent (continuum/agent/base.py dataclass fields).
import type { PolicyStore } from "@shyftlabs/continuum-core";
import type { OutputSchema, ReasoningEffort, ToolDefinition } from "@shyftlabs/continuum-llm";
import type { MCPServer, ToolExecutor } from "@shyftlabs/continuum-tools";
import type { BaseAgent } from "./base.js";
import type { AgentConfig, AgentMemoryConfig } from "./config.js";
import type { MemoryScope } from "./types/enums.js";
import type { Handoff } from "./types/handoff.js";

/** A tool as BaseAgent accepts it: an OpenAI-style dict, a ToolDefinition, or an object with `toDict()`. */
export type AgentTool =
  | ToolDefinition
  | Record<string, unknown>
  | { toDict(): Record<string, unknown> };
/** `(agent, context)` lifecycle hook. */
export type AgentHook = (agent: BaseAgent, context: Record<string, unknown>) => void;
/** `(agent, error, context)` hook. */
export type AgentErrorHook = (
  agent: BaseAgent,
  error: Error,
  context: Record<string, unknown>,
) => void;
/** `(agent, toolOrTarget, context)` hook (tool calls and handoffs). */
export type AgentNamedHook = (
  agent: BaseAgent,
  name: string,
  context: Record<string, unknown>,
) => void;
/** `(prompt, context) => prompt`, applied after templating and examples. */
export type InstructionModifier = (prompt: string, context: unknown) => string;

/** Constructor fields of {@link BaseAgent} (Python dataclass fields, camelCase). */
export interface BaseAgentInit {
  name: string;
  instructions?: string;
  /** Short description for when used as tool/route. */
  description?: string;
  /** Defaults to `settings.defaultLlmModel`, read at construction. */
  model?: string;
  /** `null` omits temperature from LLM calls. */
  temperature?: number | null;
  maxTokens?: number | null;
  /** TS-only: reasoning depth for reasoning models; `null` sends nothing. See docs/llm.md. */
  reasoningEffort?: ReasoningEffort | null;
  /** Provider body params passed through verbatim (e.g. `{reasoning_effort: "high"}`). */
  extraBody?: Record<string, unknown> | null;
  /** "strict" | "modest" | "quality": overrides SMART_GATEWAY_DEFAULT_MODE. */
  gatewayMode?: string | null;
  tools?: AgentTool[];
  toolExecutor?: ToolExecutor | null;
  mcpServers?: MCPServer[];
  policyStore?: PolicyStore | null;
  handoffs?: Handoff[];
  memoryConfig?: AgentMemoryConfig;
  config?: AgentConfig;
  outputSchema?: OutputSchema | null;
  /** Throw StructuredOutputError on a structured-output failure instead of a soft null. */
  outputSchemaStrict?: boolean;
  enableJsonMode?: boolean;
  jsonSchema?: OutputSchema | Record<string, unknown> | null;
  jsonStrict?: boolean;
  inputSchema?: OutputSchema | null;
  onStart?: AgentHook | null;
  onEnd?: AgentHook | null;
  onError?: AgentErrorHook | null;
  onToolCall?: AgentNamedHook | null;
  onHandoff?: AgentNamedHook | null;
  metadata?: Record<string, unknown>;
  tags?: string[];
  /** Static `{slot}` values; override runtime vars and `context.metadata`. */
  templateVars?: Record<string, unknown>;
  /** Few-shot examples (`{input, output}`), appended to the system prompt. */
  examples?: Record<string, unknown>[];
  instructionModifiers?: InstructionModifier[];
}

/** Options of {@link createAgent} beyond name and instructions. */
export interface CreateAgentOptions
  extends Omit<BaseAgentInit, "name" | "instructions" | "memoryConfig"> {
  memoryScope?: MemoryScope;
  storeMemories?: boolean;
  searchMemories?: boolean;
}
