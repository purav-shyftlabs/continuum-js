// agent conformance adapters for 01-WP2 (config, BaseAgent, prompt templating); used by agent.test.ts.
import * as agent from "../../../packages/agent/src/index.js"; // from src: the package exports point at dist
import { pyFormatMap } from "../../../packages/agent/src/utils/py-format.js";
import type { Adapter } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;
type Dict = Record<string, unknown>;
const toCamel = (k: string): string => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const camel = (o: Dict): Dict =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [toCamel(k), v]));

/** Rethrow with the Python class as `pyName` and Python's `str(e)` as the message. */
function py<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const err = e as Error;
    const str = err instanceof agent.AgentError ? err.toString() : err.message;
    throw Object.assign(new Error(str), { pyName: err.name });
  }
}

function buildConfig(i: Any): unknown {
  const kw = camel(i.kwargs);
  switch (i.cls) {
    case "AgentMemoryConfig.from_dict":
      return agent.AgentMemoryConfig.fromDict(i.kwargs).toDict();
    case "AgentConfig":
      return new agent.AgentConfig({
        ...kw,
        memory: new agent.AgentMemoryConfig(camel(i.kwargs.memory)),
        handoff: new agent.HandoffConfig(camel(i.kwargs.handoff)),
        toolAttention: i.kwargs.tool_attention ? camel(i.kwargs.tool_attention) : undefined,
      } as Any).toDict();
    case "ReflectionConfig":
      new agent.ReflectionConfig(kw);
      return "ok";
    default:
      return new (agent as Any)[i.cls](kw).toDict();
  }
}

/** Adapters for the 01-WP2 agent case files. */
export const agentBaseAdapters: Record<string, Adapter> = {
  "agent-name": (i) => py(() => ({ name: new agent.BaseAgent({ name: i.name, model: "m" }).name })),
  "security-posture": (i) =>
    py(() => {
      new agent.BaseAgent({
        name: "agent-x",
        model: "m",
        tools: i.tools,
        config: new agent.AgentConfig({ model: "m", strictSecurity: true }),
      });
      return "ok";
    }),
  "format-map": (i) => pyFormatMap(i.template, i.vars),
  "config-dicts": (i) => py(() => buildConfig(i)),
};
