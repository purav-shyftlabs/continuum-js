// TS-only: the export surface of @shyftlabs/continuum-agent against continuum/agent/__init__.py `__all__`
// (104 names, snake_case functions in camelCase; the I* interfaces are type-only exports, checked
// at compile time) plus the root-package alias AgentMemoryScope, and the workflow barrel against
// continuum/agent/workflow/__init__.py `__all__`.
import { describe, expect, it } from "vitest";
import type {
  IContextService,
  IExecutionService,
  IExecutor,
  IHandoffExecutor,
  IMemoryService,
  IMessageBuilder,
  ISessionService,
  IStreamExecutor,
  IToolHandler,
  IToolService,
} from "../../src/index.js";
import * as agent from "../../src/index.js";

// Compile-time check that every interface of `__all__` is exported.
export type AgentInterfaces = [
  IExecutor,
  IStreamExecutor,
  IExecutionService,
  IContextService,
  ISessionService,
  IMemoryService,
  IToolService,
  IMessageBuilder,
  IToolHandler,
  IHandoffExecutor,
];

const PY_ALL =
  `BaseAgent create_agent agent_as_tool AgentRunner RouterAgent SequentialAgent ParallelAgent
LoopAgent ReflectionAgent create_router_agent create_sequential_agent create_parallel_agent
create_loop_agent create_planner_agent create_reflection_agent create_debate_agent
create_scatter_agent create_supervised_agent generate_critique_prompt PlannerAgent PlanningConfig
HandoffManager HistorySummarizer default_history_mapper summarize_conversation RunStateManager
get_global_state_manager initialize_global_state_manager AgentConfig AgentMemoryConfig
HandoffConfig RunnerConfig RouterConfig apply_llm_route_env_overrides SequentialConfig
ParallelConfig LoopConfig ReflectionConfig AgentResponse AgentEvent EventType ResponseStatus
RunStatus RunState RunContext StepResult TokenUsage ToolExecutionSummary Handoff HandoffData
HandoffResult Route TerminationConfig TerminationType MemoryScope MergeStrategy FailStrategy
HistorySummarizationMode generate_run_id generate_handoff_id AgentError AgentConfigurationError
AgentNotFoundError AgentExecutionError AgentTimeoutError AgentToolError MaxTurnsExceededError
HandoffError HandoffNotAllowedError HandoffDepthExceededError HandoffTargetNotFoundError
WorkflowError SequentialWorkflowError ParallelWorkflowError LoopWorkflowError
LoopMaxIterationsError RouterError NoRouteFoundError RunStateError RunStateNotFoundError
RunStatePersistenceError ContextService MemoryService SessionService ToolService Executor
StreamExecutor ToolHandler HandoffExecutor MessageBuilder IExecutor IStreamExecutor
IExecutionService IContextService ISessionService IMemoryService IToolService IMessageBuilder
IToolHandler IHandoffExecutor message_to_dict validate_input create_run_context
inject_tool_context_to_prompt`.split(/\s+/);

const WORKFLOW_ALL = `DAGAgent DAGStage create_dag_agent RouterAgent SequentialAgent
create_sequential_agent ParallelAgent LoopAgent ReflectionAgent create_reflection_agent
generate_critique_prompt PlannerAgent create_planner_agent SupervisedSequentialAgent
create_supervised_agent ScatterAgent create_scatter_agent DebateAgent create_debate_agent`.split(
  /\s+/,
);

const camel = (name: string): string =>
  name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const exported = new Set(Object.keys(agent));

describe("@shyftlabs/continuum-agent export surface (TS-only)", () => {
  it("exports every runtime name of __all__ (camelCase)", () => {
    expect(PY_ALL).toHaveLength(104);
    const runtime = PY_ALL.filter((n) => !/^I[A-Z]/.test(n)).map(camel);
    expect(runtime.filter((n) => !exported.has(n))).toEqual([]);
  });

  it("exports every name of continuum.agent.workflow.__all__ from the workflow barrel", async () => {
    const workflow = await import("../../src/workflow/index.js");
    expect(WORKFLOW_ALL).toHaveLength(19);
    const names = new Set(Object.keys(workflow));
    const camelAll = WORKFLOW_ALL.map(camel);
    expect(camelAll.filter((n) => !names.has(n))).toEqual([]);
  });

  it("keeps the root-package alias AgentMemoryScope = MemoryScope", () => {
    expect(agent.AgentMemoryScope).toBe(agent.MemoryScope);
  });

  it("exports AgentRunner.runStream and the streaming smart-layer facade", async () => {
    expect(typeof agent.AgentRunner.prototype.runStream).toBe("function");
    const smart = await import("../../src/smart-layer/index.js");
    expect(typeof smart.streamModelTierTurn).toBe("function");
  });
});
