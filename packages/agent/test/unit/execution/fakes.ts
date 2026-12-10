// TS-only: shared fakes for the ported execution tests (message builder, handoff executor,
// finalizer): stub services, a scripted HandoffManager, handoff tool calls and generators.
import fc from "fast-check";
import { type Mock, vi } from "vitest";
import { MessageBuilder } from "../../../src/execution/message-builder.js";
import {
  AgentConfig,
  type AgentConfigInit,
  AgentMemoryConfig,
  AgentResponse,
  BaseAgent,
  HANDOFF_TOOL_PREFIX,
  HandoffData,
  HandoffExecutor,
  type HandoffManager,
  ResponseStatus,
  RunState,
} from "../../../src/index.js";
import type { RunContext } from "../../../src/types/run-context.js";

type Dict = Record<string, unknown>;

export const runs = { numRuns: 20 } as const;

/** Visible free text (no braces, so instructions are not templated). */
export const words: fc.Arbitrary<string> = fc.stringMatching(/^[A-Za-z0-9 .,!?'-]{1,30}$/);
/** Agent names. */
export const agentName: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/);

/** A builder agent: sanitization and injection detection off, memory search off. */
export function builderAgent(
  config: AgentConfigInit = {},
  instructions = "You are helpful.",
  name = "builder-agent",
): BaseAgent {
  return new BaseAgent({
    name,
    instructions,
    config: new AgentConfig({ inputSanitization: false, injectionDetection: false, ...config }),
    memoryConfig: new AgentMemoryConfig({ searchMemories: false }),
  });
}

export interface BuilderFakes {
  builder: MessageBuilder;
  memory: { retrieveMemories: Mock };
  session: { getConversationHistory: Mock };
}

/** A MessageBuilder over stub services returning `memories` and `history`. */
export function makeBuilder(memories: unknown[] = [], history: Dict[] = []): BuilderFakes {
  const memory = { retrieveMemories: vi.fn(async () => memories) };
  const session = { getConversationHistory: vi.fn(async () => history) };
  const builder = new MessageBuilder({
    memoryService: memory as never,
    sessionService: session as never,
  });
  return { builder, memory, session };
}

/** A handoff tool call (the prefix the SDK emits) with JSON `args`. */
export function handoffCall(target: string, args: Dict = { reason: "test handoff" }): Dict {
  return {
    id: "tc-1",
    function: { name: `${HANDOFF_TOOL_PREFIX}${target}`, arguments: JSON.stringify(args) },
  };
}

/** A run state whose stack holds `names`. */
export function runState(...names: string[]): RunState {
  const rs = new RunState({ runId: "run-1" });
  for (const n of names) rs.pushAgent(n);
  return rs;
}

export interface ScriptedManager {
  maxDepth: number;
  detectCycle: Mock;
  prepareHandoff: Mock;
  buildHandoffMessages: Mock;
  traceHandoff: Mock;
}

/**
 * A HandoffManager stand-in (Python's `MagicMock(spec=HandoffManager)`): no cycles, a real
 * HandoffData from `prepareHandoff`, and `messages` as the target's prompt.
 */
export function scriptedManager(
  messages: Dict[] = [{ role: "user", content: "hand me off" }],
): ScriptedManager {
  const manager: ScriptedManager = {
    maxDepth: 10,
    detectCycle: vi.fn(() => false),
    prepareHandoff: vi.fn(
      async (o: { fromAgent: BaseAgent; toAgent: BaseAgent; reason: string; context?: string }) =>
        new HandoffData({
          handoffId: "h1",
          fromAgent: o.fromAgent.name,
          toAgent: o.toAgent.name,
          reason: o.reason,
          context: o.context ?? null,
        }),
    ),
    buildHandoffMessages: vi.fn(() => messages),
    traceHandoff: vi.fn(async () => {}),
  };
  return manager;
}

export interface HandoffFakes {
  he: HandoffExecutor;
  manager: ScriptedManager;
  captured: RunContext[];
}

/**
 * A HandoffExecutor over a scripted manager whose inner executor records the target's context and
 * answers "ok" (or throws `fails`).
 */
export function makeHandoffExecutor(
  target: BaseAgent = new BaseAgent({ name: "agent-b", instructions: "test" }),
  options: { messages?: Dict[]; fails?: Error } = {},
): HandoffFakes {
  const manager = scriptedManager(options.messages);
  const captured: RunContext[] = [];
  const inner = {
    executeLoop: async (agent: BaseAgent, _m: Dict[], context: RunContext) => {
      captured.push(context);
      if (options.fails) throw options.fails;
      return new AgentResponse({
        content: "ok",
        agentName: agent.name,
        status: ResponseStatus.SUCCESS,
      });
    },
  };
  const he = new HandoffExecutor({
    handoffManager: manager as unknown as HandoffManager,
    agentRegistry: {},
    executor: inner,
  });
  he.registerAgent(target);
  return { he, manager, captured };
}
