// Ported from tests/unit/test_docs_agent_imports.py @ continuum 2.1.0 (fa2f7de)
// Every import the Python docs/agent.md shows resolves in the TS port (module -> TS module, snake_case
// functions -> camelCase). The pairs are the Python test's parametrisation over docs/agent.md at
// v2.1.0, in its order (pytest's duplicate-id suffixes kept); the TS docs port (08-WP7) re-checks
// its own examples.
import * as core from "@shyftlabs/continuum-core";
import { expect, it } from "vitest";
import * as agentConfig from "../../src/config.js";
import * as agent from "../../src/index.js";
import * as workflow from "../../src/workflow/index.js";
import * as supervised from "../../src/workflow/supervised.js";

const MODULES: Record<string, Record<string, unknown>> = {
  "continuum.agent": agent,
  "continuum.agent.config": agentConfig,
  "continuum.agent.workflow": workflow,
  "continuum.agent.workflow.supervised": supervised,
  "continuum.security.policy": core,
};

const DOCUMENTED =
  `continuum.agent-AgentConfig continuum.agent-AgentRunner continuum.agent-BaseAgent0
continuum.agent-BaseAgent1 continuum.agent-EventType continuum.agent-FailStrategy0
continuum.agent-FailStrategy1 continuum.agent-FailStrategy2 continuum.agent-Handoff
continuum.agent-HistorySummarizationMode continuum.agent-LoopAgent continuum.agent-MemoryScope
continuum.agent-MergeStrategy0 continuum.agent-MergeStrategy1 continuum.agent-ReflectionAgent
continuum.agent-ReflectionConfig continuum.agent-Route continuum.agent-RouterAgent
continuum.agent-RouterConfig continuum.agent-TerminationConfig continuum.agent-TerminationType0
continuum.agent-TerminationType1 continuum.agent-agent_as_tool continuum.agent-create_agent
continuum.agent-create_debate_agent continuum.agent-create_loop_agent
continuum.agent-create_parallel_agent continuum.agent-create_planner_agent
continuum.agent-create_reflection_agent continuum.agent-create_router_agent
continuum.agent-create_scatter_agent continuum.agent-create_sequential_agent
continuum.agent-create_supervised_agent continuum.agent.config-AgentConfig
continuum.agent.workflow-SupervisedSequentialAgent continuum.agent.workflow.supervised-SupervisedConfig
continuum.security.policy-AccessPolicy continuum.security.policy-PolicyStore`.split(/\s+/);

const camel = (name: string): string =>
  name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** `[module, tsName]` of a pytest id such as `continuum.agent-BaseAgent0`. */
function resolve(id: string): [string, string] {
  const [module, name] = id.split("-") as [string, string];
  return [module, camel(name.replace(/\d$/, ""))];
}

it("test_the_doc_has_imports_to_check", () => {
  expect(DOCUMENTED.length).toBeGreaterThan(10);
});

for (const id of DOCUMENTED) {
  it(`test_documented_import_resolves[${id}]`, () => {
    const [module, name] = resolve(id);
    expect(MODULES[module], module).toBeDefined();
    expect(MODULES[module]?.[name], `from ${module} import ${name}`).toBeDefined();
  });
}

for (const name of ["create_debate_agent", "create_scatter_agent", "create_supervised_agent"]) {
  it(`test_every_workflow_factory_is_exported_beside_its_siblings[${name}]`, () => {
    expect(typeof (agent as Record<string, unknown>)[camel(name)]).toBe("function");
  });
}
