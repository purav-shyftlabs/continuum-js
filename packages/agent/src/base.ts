// Port of continuum/agent/base.py: the BaseAgent definition (identity, model params, tools,
// handoffs, memory config, hooks, prompt templating, security posture) plus createAgent and
// agentAsTool.
import {
  getLogger,
  isPlainObject,
  logOpts,
  type PolicyStore,
  PY_WHITESPACE_CLASS,
  pyRegExp,
  pyRepr,
  pyStr,
  settings,
} from "@shyftlabs/continuum-core";
import { RETRIEVE_TOOL } from "@shyftlabs/continuum-headroom";
import {
  checkReasoningEffort,
  isOutputSchema,
  type OutputSchema,
  type ReasoningEffort,
} from "@shyftlabs/continuum-llm";
import type { MCPServer, ToolExecutor } from "@shyftlabs/continuum-tools";
import type {
  AgentErrorHook,
  AgentHook,
  AgentNamedHook,
  AgentTool,
  BaseAgentInit,
  CreateAgentOptions,
  InstructionModifier,
} from "./base-types.js";
import { AgentConfig, AgentMemoryConfig } from "./config.js";
import { AgentConfigurationError } from "./exceptions.js";
import { MemoryScope } from "./types/enums.js";
import { HANDOFF_TOOL_PREFIX, type Handoff } from "./types/handoff.js";
import { pyDeepCopy } from "./utils/deep-copy.js";
import { pyFormatMap } from "./utils/py-format.js";

const logger = getLogger("continuum.agent.base");

// Heuristic for "side-effectful" tool names: a false positive only adds a warning, never a block.
const SENSITIVE_TOOL_PATTERN = pyRegExp(
  "delete|remove|drop|destroy|purge|truncate|" +
    "send|email|notify|post|publish|" +
    "pay|payment|charge|refund|transfer|wire|withdraw|invoice|" +
    "shell|exec|run_command|subprocess|" +
    "write_file|upload|deploy|" +
    "revoke|grant|disable|reset",
  { ignoreCase: true },
);

const ALNUM = /^[\p{L}\p{N}]+$/u;
const TRAILING_WS = new RegExp(`[${PY_WHITESPACE_CLASS}]$`, "u");

/** The ReAct "think" tool, inserted first when `config.reactMode` and the agent has tools. */
export const THINK_TOOL: Record<string, unknown> = {
  type: "function",
  function: {
    name: "think",
    description:
      "Reason step by step before calling other tools or giving a final answer. Use this to plan your next action.",
    parameters: {
      type: "object",
      properties: {
        thought: { type: "string", description: "Your reasoning about what to do next" },
      },
      required: ["thought"],
    },
  },
};

/** Today's LOCAL date as `date.today().isoformat()`. */
function today(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${String(d.getFullYear()).padStart(4, "0")}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** `str.rstrip()` (Python whitespace). */
function rstrip(s: string): string {
  let end = s.length;
  while (end > 0 && TRAILING_WS.test(s.slice(end - 1, end))) end--;
  return s.slice(0, end);
}

/**
 * Base class for all agents: an AI entity with a role, instructions, tools, and the ability to
 * hand off to other agents.
 */
export class BaseAgent {
  name: string;
  instructions: string;
  description: string;
  model: string;
  temperature: number | null;
  maxTokens: number | null;
  /** TS-only: reasoning depth for reasoning models; `null` sends nothing. */
  reasoningEffort: ReasoningEffort | null;
  extraBody: Record<string, unknown> | null;
  gatewayMode: string | null;
  tools: AgentTool[];
  toolExecutor: ToolExecutor | null;
  mcpServers: MCPServer[];
  policyStore: PolicyStore | null;
  handoffs: Handoff[];
  memoryConfig: AgentMemoryConfig;
  config: AgentConfig;
  outputSchema: OutputSchema | null;
  outputSchemaStrict: boolean;
  enableJsonMode: boolean;
  jsonSchema: OutputSchema | Record<string, unknown> | null;
  jsonStrict: boolean;
  inputSchema: OutputSchema | null;
  onStart: AgentHook | null;
  onEnd: AgentHook | null;
  onError: AgentErrorHook | null;
  onToolCall: AgentNamedHook | null;
  onHandoff: AgentNamedHook | null;
  metadata: Record<string, unknown>;
  tags: string[];
  templateVars: Record<string, unknown>;
  examples: Record<string, unknown>[];
  instructionModifiers: InstructionModifier[];

  constructor(init: BaseAgentInit) {
    this.name = init.name;
    this.instructions = init.instructions ?? "";
    this.description = init.description ?? "";
    this.model = init.model ?? settings.defaultLlmModel;
    this.temperature = init.temperature === undefined ? 0.7 : init.temperature;
    this.maxTokens = init.maxTokens ?? null;
    this.reasoningEffort = checkReasoningEffort(init.reasoningEffort);
    this.extraBody = init.extraBody ?? null;
    this.gatewayMode = init.gatewayMode ?? null;
    this.tools = init.tools ?? [];
    this.toolExecutor = init.toolExecutor ?? null;
    this.mcpServers = init.mcpServers ?? [];
    this.policyStore = init.policyStore ?? null;
    this.handoffs = init.handoffs ?? [];
    this.memoryConfig = init.memoryConfig ?? new AgentMemoryConfig();
    this.config = init.config ?? new AgentConfig();
    this.outputSchema = init.outputSchema ?? null;
    this.outputSchemaStrict = init.outputSchemaStrict ?? false;
    this.enableJsonMode = init.enableJsonMode ?? false;
    this.jsonSchema = init.jsonSchema ?? null;
    this.jsonStrict = init.jsonStrict ?? true;
    this.inputSchema = init.inputSchema ?? null;
    this.onStart = init.onStart ?? null;
    this.onEnd = init.onEnd ?? null;
    this.onError = init.onError ?? null;
    this.onToolCall = init.onToolCall ?? null;
    this.onHandoff = init.onHandoff ?? null;
    this.metadata = init.metadata ?? {};
    this.tags = init.tags ?? [];
    this.templateVars = init.templateVars ?? {};
    this.examples = init.examples ?? [];
    this.instructionModifiers = init.instructionModifiers ?? [];
    this.validate();
    this.checkSecurityPosture();
  }

  /** Validate agent configuration (`AgentConfigurationError`). */
  protected validate(): void {
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
    if (!ALNUM.test(this.name.replaceAll("-", "").replaceAll("_", ""))) {
      throw new AgentConfigurationError(
        `Agent name '${this.name}' must be alphanumeric with hyphens/underscores only`,
      );
    }
    for (const handoff of this.handoffs) {
      if (handoff.targetAgent === this.name) {
        throw new AgentConfigurationError(`Agent '${this.name}' cannot hand off to itself`);
      }
    }
  }

  /** Best-effort tool names: `.function.name`, a dict's `function.name` or `name`, or `.name`. */
  protected toolNames(): string[] {
    const names: string[] = [];
    for (const tool of this.tools as unknown[]) {
      let name: unknown = null;
      const t = tool as { function?: { name?: unknown } | null; name?: unknown } | null;
      const fn = t?.function;
      if (fn?.name) name = fn.name;
      else if (isPlainObject(tool)) {
        const f = tool.function;
        if (isPlainObject(f)) name = f.name;
        name = name || tool.name;
      } else name = t?.name;
      if (name) names.push(pyStr(name));
    }
    return names;
  }

  /** True if authorization is wired (a policy store is configured). */
  protected hasAuthorization(): boolean {
    return this.policyStore !== null && this.policyStore !== undefined;
  }

  /**
   * Warn (or, under strict_security, throw) when this agent can take side-effectful actions but
   * has no authorization configured: the fail-open default made visible (security finding F1).
   */
  protected checkSecurityPosture(): void {
    if (this.hasAuthorization()) return;
    const sensitive = this.toolNames().filter((n) => SENSITIVE_TOOL_PATTERN.test(n));
    if (sensitive.length === 0) return;
    const message =
      `Agent '${this.name}' has side-effectful tools ${pyRepr(sensitive)} but no ` +
      "policy_store is configured — these tool calls will run " +
      "UNAUTHORIZED. Wire a policy store (e.g. " +
      "PolicyStore.default_deny([...])). Set " +
      "config.strict_security=True to make this a hard error.";
    if (this.config.strictSecurity) throw new AgentConfigurationError(message);
    logger.warning("%s", message);
  }

  /** The system prompt without runtime context (modifiers run on every access). */
  get systemPrompt(): string {
    return this.resolveSystemPrompt(null);
  }

  /**
   * Build the final system prompt: (1) `{slot}` templating from built-in runtime vars
   * (`agent_name`, `date`, `user_id`, `session_id`, `run_id`), then `context.metadata`, then
   * `templateVars`, unknown slots left as-is; (2) few-shot examples; (3) instruction modifiers.
   */
  resolveSystemPrompt(context: unknown = null): string {
    let prompt = this.instructions;
    if (prompt.includes("{")) {
      const ctx = context as {
        userId?: unknown;
        sessionId?: unknown;
        runId?: unknown;
        metadata?: unknown;
      } | null;
      const vars: Record<string, unknown> = {
        agent_name: this.name,
        date: today(),
        user_id: ctx?.userId || "",
        session_id: ctx?.sessionId || "",
        run_id: ctx?.runId || "",
      };
      if (ctx !== null && ctx !== undefined && isPlainObject(ctx.metadata)) {
        Object.assign(vars, ctx.metadata);
      }
      Object.assign(vars, this.templateVars);
      try {
        prompt = pyFormatMap(prompt, vars);
      } catch (e) {
        logger.warning(
          "Template rendering failed for agent '%s': %s. Using unrendered instructions.",
          this.name,
          e,
          logOpts({ excInfo: e }),
        );
      }
    }

    if (this.examples.length > 0) {
      const lines = ["\n\nExamples:"];
      for (const ex of this.examples) {
        lines.push(`Input: ${pyStr(Object.hasOwn(ex, "input") ? ex.input : "")}`);
        lines.push(`Output: ${pyStr(Object.hasOwn(ex, "output") ? ex.output : "")}`);
        lines.push("");
      }
      prompt = `${rstrip(prompt)}\n${rstrip(lines.join("\n"))}`;
    }

    for (const modifier of this.instructionModifiers) {
      try {
        prompt = modifier(prompt, context);
      } catch (e) {
        logger.warning(
          "Instruction modifier '%s' failed for agent '%s': %s. Skipping modifier.",
          modifier.name || String(modifier),
          this.name,
          e,
          logOpts({ excInfo: e }),
        );
      }
    }
    return prompt;
  }

  /**
   * All tools formatted for the LLM: regular tools, then handoff tools; the think tool first under
   * react_mode, and the Headroom retrieve tool last when enabled. Only agents with regular tools
   * get either, and the order is byte-stable across turns (prompt-cache prefix).
   */
  getToolsForLlm(): Record<string, unknown>[] {
    const tools: Record<string, unknown>[] = [];
    for (const tool of this.tools) {
      const t = tool as { toDict?: unknown };
      if (isPlainObject(tool)) tools.push(tool);
      else if (typeof t.toDict === "function") tools.push(t.toDict());
      else tools.push(tool as unknown as Record<string, unknown>);
    }
    const hasRegularTools = tools.length > 0;
    for (const handoff of this.handoffs) tools.push(handoff.toToolDefinition());
    if (this.config?.reactMode && hasRegularTools) tools.unshift(THINK_TOOL);
    if (hasRegularTools && settings.headroomEnabled) tools.push(RETRIEVE_TOOL);
    return tools;
  }

  /** The handoff to `targetName`, or null. */
  getHandoff(targetName: string): Handoff | null {
    return this.handoffs.find((h) => h.targetAgent === targetName) ?? null;
  }

  /** True if this agent may hand off to `targetName`. */
  canHandoffTo(targetName: string): boolean {
    return this.getHandoff(targetName) !== null;
  }

  /** `[true, target]` when `toolName` is a declared handoff tool, else `[false, null]`. */
  isHandoffToolCall(toolName: string): [boolean, string | null] {
    if (toolName.startsWith(HANDOFF_TOOL_PREFIX)) {
      const target = toolName.slice(HANDOFF_TOOL_PREFIX.length);
      if (this.canHandoffTo(target)) return [true, target];
    }
    return [false, null];
  }

  /**
   * A copy with optional overrides; mutable nested structures are deep-copied. Always a plain
   * BaseAgent, even for subclasses.
   */
  clone(overrides: Partial<BaseAgentInit> = {}): BaseAgent {
    // PARITY(py-2.1.0): clone drops output_schema_strict and gateway_mode (back to defaults).
    const current: BaseAgentInit = {
      name: this.name,
      instructions: this.instructions,
      description: this.description,
      model: this.model,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
      reasoningEffort: this.reasoningEffort,
      extraBody: pyDeepCopy(this.extraBody),
      tools: pyDeepCopy(this.tools),
      toolExecutor: this.toolExecutor,
      mcpServers: [...this.mcpServers],
      policyStore: this.policyStore,
      handoffs: pyDeepCopy(this.handoffs),
      memoryConfig: pyDeepCopy(this.memoryConfig),
      config: pyDeepCopy(this.config),
      outputSchema: this.outputSchema,
      enableJsonMode: this.enableJsonMode,
      jsonSchema: isPlainObject(this.jsonSchema) ? pyDeepCopy(this.jsonSchema) : this.jsonSchema,
      jsonStrict: this.jsonStrict,
      inputSchema: this.inputSchema,
      onStart: this.onStart,
      onEnd: this.onEnd,
      onError: this.onError,
      onToolCall: this.onToolCall,
      onHandoff: this.onHandoff,
      metadata: pyDeepCopy(this.metadata),
      tags: [...this.tags],
      templateVars: pyDeepCopy(this.templateVars),
      examples: pyDeepCopy(this.examples),
      instructionModifiers: [...this.instructionModifiers],
    };
    return new BaseAgent({ ...current, ...overrides });
  }

  /** Dictionary representation for serialization and logging (snake_case, Python key order). */
  toDict(): Record<string, unknown> {
    const js = this.jsonSchema;
    return {
      name: this.name,
      instructions: this.instructions,
      description: this.description,
      model: this.model,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      // TS-only key, emitted only when set so the Python-shaped dict is unchanged by default.
      ...(this.reasoningEffort != null && { reasoning_effort: this.reasoningEffort }),
      extra_body: pyDeepCopy(this.extraBody),
      tools: this.tools.map((t) => (isPlainObject(t) ? t : pyStr(t))),
      handoffs: this.handoffs.map((h) => ({
        target_agent: h.targetAgent,
        description: h.description,
        return_to_parent: h.returnToParent,
      })),
      memory_config: this.memoryConfig.toDict(),
      config: this.config.toDict(),
      output_schema: this.outputSchema ? this.outputSchema.name : null,
      enable_json_mode: this.enableJsonMode,
      json_schema: isOutputSchema(js) ? js.name : isPlainObject(js) ? js : null,
      json_strict: this.jsonStrict,
      metadata: this.metadata,
      tags: this.tags,
      template_vars: this.templateVars,
      examples: this.examples,
      has_instruction_modifiers: this.instructionModifiers.length > 0,
    };
  }

  /** This agent as a tool another agent can call (`consult_<name>`). */
  toToolDefinition(description: string | null = null): Record<string, unknown> {
    return {
      type: "function",
      function: {
        name: `consult_${this.name.replaceAll("-", "_")}`,
        description: description || this.description || `Consult ${this.name} agent`,
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "The query or task for the agent" },
            context: { type: "string", description: "Additional context for the agent" },
          },
          required: ["query"],
        },
      },
    };
  }

  /** `BaseAgent(name='x', model='y', tools=N, handoffs=M)`, as Python's `repr`. */
  toString(): string {
    return (
      `BaseAgent(name=${pyRepr(this.name)}, model=${pyRepr(this.model)}, ` +
      `tools=${this.tools.length}, handoffs=${this.handoffs.length})`
    );
  }
}

Object.defineProperty(BaseAgent.prototype, Symbol.for("nodejs.util.inspect.custom"), {
  value(this: BaseAgent): string {
    return this.toString();
  },
});

/** A tool definition that wraps `agent`, for hierarchical compositions. */
export function agentAsTool(
  agent: BaseAgent,
  description: string | null = null,
): Record<string, unknown> {
  return agent.toToolDefinition(description);
}

/** Create an agent with common defaults (one memory scope for search and store). */
export function createAgent(
  name: string,
  instructions: string,
  options: CreateAgentOptions = {},
): BaseAgent {
  const {
    model,
    tools,
    handoffs,
    memoryScope = MemoryScope.USER,
    storeMemories = true,
    searchMemories = true,
    outputSchema = null,
    ...rest
  } = options;
  const memoryConfig = new AgentMemoryConfig({
    searchMemories,
    storeMemories,
    searchScope: memoryScope,
    storeScope: memoryScope,
  });
  return new BaseAgent({
    ...rest,
    name,
    instructions,
    model: model || settings.defaultLlmModel,
    tools: tools || [],
    handoffs: handoffs || [],
    memoryConfig,
    outputSchema,
  });
}
