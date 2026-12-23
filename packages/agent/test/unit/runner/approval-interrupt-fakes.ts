// TS-only: shared fakes for the approval interrupt/resume suites: an "ops" agent with one MCP tool
// behind the approval gate, a scripted LLM, and a helper that pauses a real run.
import { functionTool, MCPServerFunction, ToolExecutor } from "@shyftlabs/continuum-tools";
import { vi } from "vitest";
import {
  AgentConfig,
  type AgentConfigInit,
  type AgentResponse,
  type AgentRunner,
  type AgentRunnerOptions,
  BaseAgent,
  type BaseAgentInit,
  type ExecutorLLMResponse,
  ToolApprovalDecision,
  type ToolApprovalHandler,
} from "../../../src/index.js";
import { llmResponse, makeRunner } from "./runner-fakes.js";

type Dict = Record<string, unknown>;

export const callOf = (id: string, name: string, args: Dict): Dict => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

export const toolCalls = (calls: Dict[]): ExecutorLLMResponse =>
  ({ ...llmResponse(""), tool_calls: calls }) as ExecutorLLMResponse;

export interface ScriptedLlm {
  chat: ReturnType<typeof vi.fn>;
  chatStream: ReturnType<typeof vi.fn>;
  isEnabled: boolean;
  seen: Dict[][];
}

/** An LLM that answers call n (0-based) with `script(n, messages)`; records each call's messages. */
export function scripted(
  script: (n: number, messages: Dict[]) => ExecutorLLMResponse,
): ScriptedLlm {
  const seen: Dict[][] = [];
  const chat = vi.fn(async (messages: Dict[]): Promise<ExecutorLLMResponse> => {
    seen.push(messages.map((m) => ({ ...m })));
    return script(seen.length - 1, messages);
  });
  return { chat, chatStream: vi.fn(), isEnabled: true, seen };
}

/** Asks for `calls` first, then answers `final`. */
export const asksThen = (calls: Dict[], final = "done"): ScriptedLlm =>
  scripted((n) => (n === 0 ? toolCalls(calls) : llmResponse(final)));

/** Always answers `final`. */
export const answers = (final = "done"): ScriptedLlm => scripted(() => llmResponse(final));

export const deferAll: ToolApprovalHandler = async () =>
  new ToolApprovalDecision({ approved: false, deferred: true });

export interface OpsOptions {
  handler?: ToolApprovalHandler | null;
  interruptOnDefer?: boolean;
  /** The tool throws when called with this text. */
  throwOn?: string;
  config?: AgentConfigInit;
  agent?: Partial<BaseAgentInit>;
}

/** What {@link ops} builds. */
export interface Ops {
  agent: BaseAgent;
  invoked: Dict[];
  toolName: string;
}

/** What {@link pause} returns: the {@link Ops} plus the paused run. */
export interface Paused extends Ops {
  calls: Dict[];
  first: AgentResponse;
  state: Dict;
}

/** The "ops-agent" with one approval-gated tool `send({ text })`; `invoked` records each call. */
export async function ops(o: OpsOptions = {}): Promise<Ops> {
  const invoked: Dict[] = [];
  const server = new MCPServerFunction("ops", [
    functionTool(
      (a) => {
        if (o.throwOn !== undefined && a.text === o.throwOn) throw new Error("send failed");
        invoked.push(a);
        return JSON.stringify({ sent: a.text });
      },
      {
        name: "send",
        description: "Send a message.",
        schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ),
  ]);
  const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
  await executor.initialize();
  const tools = executor.getToolDefinitions();
  const toolName = String((tools[0] as { function: { name: string } }).function.name);
  const agent = new BaseAgent({
    name: "ops-agent",
    instructions: "Operate.",
    mcpServers: [server],
    toolExecutor: executor,
    tools,
    config: new AgentConfig({
      toolApproval: [toolName],
      approvalHandler: o.handler === undefined ? deferAll : o.handler,
      interruptOnDefer: o.interruptOnDefer ?? true,
      ...o.config,
    }),
    ...o.agent,
  });
  return { agent, invoked, toolName };
}

export const runnerOf = (llm: ScriptedLlm, options: AgentRunnerOptions = {}): AgentRunner =>
  makeRunner({ llmClient: llm as never, ...options });

export const toolMessages = (msgs: Dict[]): Dict[] => msgs.filter((m) => m.role === "tool");

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Pause a real run on `send` calls with these texts; returns the agent, tool log and response. */
export async function pause(
  texts: string[],
  o: OpsOptions = {},
  runOptions: Dict = {},
): Promise<Paused> {
  const s = await ops(o);
  const calls = texts.map((text, i) => callOf(`call_${i}`, s.toolName, { text }));
  const first = await runnerOf(asksThen(calls)).run(s.agent, "go", { userId: "u1", ...runOptions });
  return { ...s, calls, first, state: clone(first.runState) as Dict };
}
