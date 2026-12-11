// TS-only: shared fakes for the ported AgentRunner tests: a runner wired with null services, scripted
// LLM clients, a fake session client, a stub workflow agent and identifier generators.
import { type IContainer, PyDateTime } from "@shyftlabs/continuum-core";
import { SessionMetadata } from "@shyftlabs/continuum-session";
import fc from "fast-check";
import { type Mock, vi } from "vitest";
import {
  AgentConfig,
  type AgentConfigInit,
  AgentMemoryConfig,
  type AgentMemoryConfigInit,
  AgentResponse,
  AgentRunner,
  type AgentRunnerOptions,
  BaseAgent,
  type BaseAgentInit,
  type ExecutorLLMResponse,
  PrepareRunResult,
  ResponseStatus,
  type RunContext,
  RunnerConfig,
  RunState,
} from "../../../src/index.js";

type Dict = Record<string, unknown>;

export const runs = { numRuns: 15 } as const;

/** Clean scope ids (letters, digits, - _ . @). */
export const cleanId: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9._@-]{0,20}$/);
/** Agent names (alphanumeric with hyphens/underscores). */
export const agentName: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/);
/** Free text without control characters. */
export const words: fc.Arbitrary<string> = fc.stringMatching(/^[A-Za-z0-9 .,'-]{1,30}$/);

/** A container with no clients (Python: a MagicMock container whose clients are None). */
export const nullContainer = (): IContainer =>
  ({
    llmClient: null,
    memoryClient: null,
    sessionClient: null,
    sessionProvider: null,
    connectors: null,
    backgroundTasks: null,
    langfuseClient: null,
    tracingManager: null,
    toolExecutor: null,
    systemOneClassifier: null,
  }) as unknown as IContainer;

/** An LLM response with no tool calls. */
export const llmResponse = (content: string, model = "gpt-4o-mini"): ExecutorLLMResponse => ({
  content,
  tool_calls: null,
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  model,
});

/** An LLM client whose `chat` always answers `content`. */
export const llmClient = (
  content = "ok",
): { chat: Mock; chatStream: Mock; isEnabled: boolean } => ({
  chat: vi.fn(async () => llmResponse(content)),
  chatStream: vi.fn(),
  isEnabled: true,
});

/** A runner with a mocked LLM and no memory/session/tool services (persistState off). */
export function makeRunner(options: AgentRunnerOptions = {}): AgentRunner {
  return new AgentRunner({
    container: nullContainer(),
    llmClient: llmClient(),
    config: new RunnerConfig({ persistState: false }),
    ...options,
  });
}

/** A plain agent (Python `_make_agent`). */
export const makeAgent = (
  init: Partial<BaseAgentInit> = {},
  config: AgentConfigInit = {},
  memory: AgentMemoryConfigInit = {},
): BaseAgent =>
  new BaseAgent({
    name: "test-agent",
    instructions: "You are a test agent.",
    model: "gpt-4o-mini",
    config: new AgentConfig(config),
    memoryConfig: new AgentMemoryConfig(memory),
    ...init,
  });

/** A workflow agent whose orchestration lives in `execute()` (Python `StubWorkflowAgent`). */
export class StubWorkflowAgent extends BaseAgent {
  executeCalls: Array<{ input: string; runner: unknown; context: RunContext }> = [];
  fail = false;

  async execute(inputText: string, runner: unknown, context: RunContext): Promise<AgentResponse> {
    this.executeCalls.push({ input: inputText, runner, context });
    if (this.fail) throw new Error("boom in a workflow step");
    return new AgentResponse({
      content: `ORCHESTRATED:${inputText}`,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
    });
  }
}

export const workflowAgent = (name = "wf", fail = false): StubWorkflowAgent => {
  const wf = new StubWorkflowAgent({ name, instructions: "orchestrate" });
  wf.fail = fail;
  return wf;
};

/** Session metadata for an existing session owned by `userId`. */
export const sessionMetadata = (userId: string | null, sessionId = "abc"): SessionMetadata => {
  const now = PyDateTime.now();
  return new SessionMetadata({ sessionId, userId, createdAt: now, lastAccessedAt: now });
};

export interface FakeSessionClient {
  isEnabled: boolean;
  persistenceDegraded: boolean;
  config: { strict_sessions: boolean };
  getSessionMetadata: Mock;
  getConversationHistory: Mock;
  addMessage: Mock;
  updateSessionMetadata: Mock;
}

/** A session client exposing what the preflight and load paths touch. */
export function sessionClient(
  o: {
    metadata?: SessionMetadata | null;
    strict?: boolean;
    degraded?: boolean;
    enabled?: boolean;
  } = {},
): FakeSessionClient {
  return {
    isEnabled: o.enabled ?? true,
    persistenceDegraded: o.degraded ?? false,
    config: { strict_sessions: o.strict ?? false },
    getSessionMetadata: vi.fn(async () => o.metadata ?? null),
    getConversationHistory: vi.fn(async () => []),
    addMessage: vi.fn(async () => undefined),
    updateSessionMetadata: vi.fn(async () => true),
  };
}

/** A disabled memory client, so memory retrieval is a no-op. */
export const disabledMemory = (): Dict =>
  ({
    isEnabled: false,
    config: { memory_isolation: "user" },
    search: vi.fn(async () => ({ results: [], totalResults: 0 })),
  }) as Dict;

/** A run state holding `agentName` on its stack. */
export function runStateFor(agentName = "test-agent", messages: Dict[] = []): RunState {
  const rs = new RunState({ runId: "run-test" });
  rs.pushAgent(agentName);
  rs.messages = messages;
  return rs;
}

/** Stub `_prepareRun` to succeed with `context` and `runState`. */
export function stubPrepare(runner: AgentRunner, context: RunContext, runState: RunState): Mock {
  const fn = vi.fn(
    async () =>
      new PrepareRunResult({
        success: true,
        context,
        runState,
        userMessageIndex: 1,
        toolContextState: null,
      }),
  );
  runner._prepareRun = fn;
  return fn;
}

/** The WARNING messages captured from the runner logger. */
export const warningText = (records: { levelname: string; getMessage(): string }[]): string =>
  records
    .filter((r) => r.levelname === "WARNING")
    .map((r) => r.getMessage())
    .join("\n");
