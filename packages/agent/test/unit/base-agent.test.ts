// TS-only: BaseAgent behaviour spec 01 §3.4 pins that no single Python test covers (prompt layers,
// tool list order, handoff helpers, toDict, factories). Golden format_map/name/posture/config
// vectors from the real Python are in conformance/fixtures/agent.
import { PY_WHITESPACE_CLASS } from "@shyftlabs/continuum-core";
import { RETRIEVE_TOOL } from "@shyftlabs/continuum-headroom";
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AgentConfig,
  AgentConfigurationError,
  agentAsTool,
  BaseAgent,
  createAgent,
  createRunContext,
  Handoff,
  MemoryScope,
  THINK_TOOL,
} from "../../src/index.js";

const TRAILING_WS = new RegExp(`[${PY_WHITESPACE_CLASS}]+$`, "u");
const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 25 });
};

const word = fc.stringMatching(/^[A-Za-z0-9]{1,8}$/);
const agentName = fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/);
const tool = (name: string) => ({ type: "function", function: { name, description: "d" } });
const text = fc.string().map((s) => s.replaceAll("{", "(").replaceAll("}", ")"));

describe("resolveSystemPrompt", () => {
  it("fills runtime slots, then context.metadata, then templateVars (highest)", () => {
    run(
      fc.property(word, word, word, word, (user, session, meta, tv) => {
        const agent = new BaseAgent({
          name: "a",
          instructions: "{agent_name}|{user_id}|{session_id}|{run_id}|{m}|{slot}|{date}|{missing}",
          templateVars: { slot: tv },
        });
        const ctx = createRunContext({
          runId: "r1",
          userId: user,
          sessionId: session,
          metadata: { m: meta, slot: "from-meta", user_id: user },
        });
        const parts = agent.resolveSystemPrompt(ctx).split("|");
        expect(parts.slice(0, 6)).toEqual(["a", user, session, "r1", meta, tv]);
        expect(parts[6]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(parts[7]).toBe("{missing}");
      }),
    );
  });

  it("renders runtime slots as empty strings without a context", () => {
    const agent = new BaseAgent({ name: "a", instructions: "[{user_id}][{session_id}][{run_id}]" });
    expect(agent.systemPrompt).toBe("[][][]");
  });

  it("keeps the unrendered instructions and warns when Python's format_map would raise", () => {
    run(
      fc.property(text, fc.constantFrom("{}", "{0}", "}", '{"a": 1}', "{x!z}"), (t, bad) => {
        const logs = captureLogs({ logger: "continuum.agent.base" });
        const agent = new BaseAgent({ name: "a", instructions: `${t}${bad}{user_id}` });
        expect(agent.resolveSystemPrompt(null)).toBe(`${t}${bad}{user_id}`);
        expect(
          logs.records.some((r) => r.getMessage().startsWith("Template rendering failed")),
        ).toBe(true);
      }),
    );
  });

  it("appends few-shot examples after rstrip, as Python does", () => {
    run(
      fc.property(text, fc.array(fc.tuple(text, text), { maxLength: 3 }), (instr, exs) => {
        fc.pre(exs.length > 0);
        const agent = new BaseAgent({
          name: "a",
          instructions: instr,
          examples: exs.map(([input, output]) => ({ input, output })),
        });
        const lines = [
          "\n\nExamples:",
          ...exs.flatMap(([i, o]) => [`Input: ${i}`, `Output: ${o}`, ""]),
        ];
        const rstrip = (s: string) => s.replace(TRAILING_WS, "");
        expect(agent.systemPrompt).toBe(`${rstrip(instr)}\n${rstrip(lines.join("\n"))}`);
      }),
    );
  });

  it("applies modifiers in order and skips one that throws", () => {
    run(
      fc.property(text, word, word, (instr, a, b) => {
        const logs = captureLogs({ logger: "continuum.agent.base" });
        const agent = new BaseAgent({
          name: "a",
          instructions: instr,
          instructionModifiers: [
            (p) => `${p}${a}`,
            function broken() {
              throw new Error("boom");
            },
            (p, ctx) => `${p}${b}${ctx === null ? "" : "!"}`,
          ],
        });
        expect(agent.resolveSystemPrompt(null)).toBe(`${instr}${a}${b}`);
        expect(
          logs.records.some((r) => r.getMessage().startsWith("Instruction modifier 'broken'")),
        ).toBe(true);
      }),
    );
  });
});

describe("getToolsForLlm", () => {
  it("orders think, regular tools, handoffs, retrieve (byte-stable)", () => {
    run(
      fc.property(
        fc.uniqueArray(word, { maxLength: 3 }),
        fc.uniqueArray(word, { maxLength: 2 }),
        fc.boolean(),
        fc.boolean(),
        (tools, targets, react, headroom) => {
          overrideSettings({ headroomEnabled: headroom });
          const agent = new BaseAgent({
            name: "agent-x",
            tools: tools.map(tool),
            handoffs: targets.map((t) => new Handoff({ targetAgent: `h${t}`, description: "d" })),
            config: new AgentConfig({ reactMode: react }),
          });
          const has = tools.length > 0;
          const expected = [
            ...(react && has ? [THINK_TOOL] : []),
            ...tools.map(tool),
            ...targets.map((t) =>
              new Handoff({ targetAgent: `h${t}`, description: "d" }).toToolDefinition(),
            ),
            ...(headroom && has ? [RETRIEVE_TOOL] : []),
          ];
          expect(agent.getToolsForLlm()).toEqual(expected);
          expect(agent.getToolsForLlm()).toEqual(agent.getToolsForLlm());
        },
      ),
    );
  });

  it("uses toDict() for tool objects that have one; a dict stays as-is", () => {
    class Def {
      toDict() {
        return tool("x");
      }
    }
    const dict = { toDict: () => tool("y") };
    expect(new BaseAgent({ name: "a", tools: [new Def(), dict] }).getToolsForLlm()).toEqual([
      tool("x"),
      dict,
    ]);
  });
});

describe("handoffs", () => {
  it("recognises only declared handoff targets", () => {
    run(
      fc.property(fc.uniqueArray(word, { minLength: 1, maxLength: 3 }), word, (targets, other) => {
        fc.pre(!targets.includes(other));
        const agent = new BaseAgent({
          name: "router",
          handoffs: targets.map((t) => new Handoff({ targetAgent: t, description: "d" })),
        });
        for (const t of targets)
          expect(agent.isHandoffToolCall(`handoff_to_${t}`)).toEqual([true, t]);
        expect(agent.isHandoffToolCall(`handoff_to_${other}`)).toEqual([false, null]);
        expect(agent.isHandoffToolCall(targets[0] as string)).toEqual([false, null]);
        expect(agent.getHandoff(other)).toBeNull();
      }),
    );
  });

  it("refuses a handoff to itself", () => {
    run(
      fc.property(agentName, (name) => {
        const build = () =>
          new BaseAgent({ name, handoffs: [new Handoff({ targetAgent: name, description: "d" })] });
        expect(build).toThrow(AgentConfigurationError);
        expect(build).toThrow(`Agent '${name}' cannot hand off to itself`);
      }),
    );
  });
});

describe("serialisation", () => {
  it("toDict keeps Python's keys and order; schemas render as their names", () => {
    const schema = defineOutputSchema("Answer", z.object({ a: z.string() }));
    const agent = new BaseAgent({
      name: "a",
      model: "m",
      tools: [tool("x")],
      outputSchema: schema,
      jsonSchema: schema,
      instructionModifiers: [(p) => p],
    });
    const d = agent.toDict();
    expect(Object.keys(d)).toEqual([
      "name",
      "instructions",
      "description",
      "model",
      "temperature",
      "max_tokens",
      "extra_body",
      "tools",
      "handoffs",
      "memory_config",
      "config",
      "output_schema",
      "enable_json_mode",
      "json_schema",
      "json_strict",
      "metadata",
      "tags",
      "template_vars",
      "examples",
      "has_instruction_modifiers",
    ]);
    expect([d.output_schema, d.json_schema, d.has_instruction_modifiers]).toEqual([
      "Answer",
      "Answer",
      true,
    ]);
    expect(String(agent)).toBe("BaseAgent(name='a', model='m', tools=1, handoffs=0)");
  });

  it("agentAsTool names the tool consult_<name with _ for ->", () => {
    run(
      fc.property(agentName, fc.option(word, { nil: null }), (name, desc) => {
        const def = agentAsTool(new BaseAgent({ name }), desc) as {
          function: Record<string, unknown>;
        };
        expect(def.function.name).toBe(`consult_${name.replaceAll("-", "_")}`);
        expect(def.function.description).toBe(desc || `Consult ${name} agent`);
      }),
    );
  });

  it("clone drops outputSchemaStrict and gatewayMode, as Python 2.1.0 does", () => {
    // PARITY(py-2.1.0): BaseAgent.clone does not copy output_schema_strict or gateway_mode.
    const agent = new BaseAgent({ name: "a", outputSchemaStrict: true, gatewayMode: "strict" });
    const c = agent.clone();
    expect([c.outputSchemaStrict, c.gatewayMode]).toEqual([false, null]);
    expect(c).toBeInstanceOf(BaseAgent);
  });
});

describe("createAgent", () => {
  it("uses one memory scope for search and store, and the settings model by default", () => {
    run(
      fc.property(fc.constantFrom(...Object.values(MemoryScope)), fc.boolean(), (scope, store) => {
        const agent = createAgent("a", "x", { memoryScope: scope, storeMemories: store });
        expect([agent.memoryConfig.searchScope, agent.memoryConfig.storeScope]).toEqual([
          scope,
          scope,
        ]);
        expect(agent.memoryConfig.storeMemories).toBe(store);
        expect(agent.model).toBeTruthy();
      }),
    );
  });
});
