// Ported from tests/e2e/test_agent_tools.py @ continuum 2.1.0 (fa2f7de)
//
// Agents calling tools on fake MCP servers through a real LLM: tool choice, chaining, multi-tool
// queries, tool errors and multi-step lookups. Skipped without an LLM key or on a credential error.
import { fakeMcpServer, type Tool } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it } from "vitest";
import { createRunContext } from "../../src/index.js";
import { live, makeAgentWithTools, text } from "./live.js";

const tool = (name: string, description: string, props: Record<string, string>): Tool => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(props).map(([k, d]) => [k, { type: "string", description: d }]),
    ),
    required: Object.keys(props),
  },
});
const ctx = (runId: string) => ({ context: createRunContext({ runId }) });
const pyStrFloat = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** CalculatorMCPServer. */
function calculator() {
  const calculate: Tool = {
    name: "calculate",
    description: "Perform arithmetic. Operations: add, subtract, multiply, divide.",
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", description: "One of: add, subtract, multiply, divide" },
        a: { type: "number", description: "First number" },
        b: { type: "number", description: "Second number" },
      },
      required: ["operation", "a", "b"],
    },
  };
  return fakeMcpServer({
    name: "calculator-server",
    tools: [calculate],
    call: (name, args) => {
      if (name !== "calculate") return text(`Unknown tool: ${name}`, true);
      const op = String(args.operation ?? "add");
      const a = Number(args.a ?? 0);
      const b = Number(args.b ?? 0);
      if (op === "add") return text(pyStrFloat(a + b));
      if (op === "subtract") return text(pyStrFloat(a - b));
      if (op === "multiply") return text(pyStrFloat(a * b));
      if (op === "divide")
        return b === 0 ? text("Error: Division by zero", true) : text(pyStrFloat(a / b));
      return text(`Unknown operation: ${op}`, true);
    },
  });
}

/** WeatherAndTimeMCPServer. */
function weatherAndTime() {
  const weather: Record<string, [number, string, number]> = {
    "new york": [72, "sunny", 45],
    london: [58, "cloudy", 78],
    tokyo: [85, "humid", 90],
  };
  const times: Record<string, string> = { UTC: "14:30", EST: "09:30", PST: "06:30", JST: "23:30" };
  return fakeMcpServer({
    name: "weather-time-server",
    tools: [
      tool("get_weather", "Get current weather for a city. Returns temperature and conditions.", {
        city: "City name",
      }),
      tool("get_time", "Get current time in a timezone.", {
        timezone: "Timezone like UTC, EST, PST",
      }),
    ],
    call: (name, args) => {
      if (name === "get_weather") {
        const city = String(args.city ?? "Unknown");
        const [t, c, h] = weather[city.toLowerCase()] ?? [65, "partly cloudy", 50];
        return text(`Weather in ${city}: ${t}°F, ${c}, humidity ${h}%`);
      }
      if (name === "get_time") {
        const tz = String(args.timezone ?? "UTC");
        return text(`Current time in ${tz}: ${times[tz.toUpperCase()] ?? "12:00"}`);
      }
      return text(`Unknown tool: ${name}`, true);
    },
  });
}

/** FailingToolMCPServer. */
const failing = () =>
  fakeMcpServer({
    name: "failing-server",
    tools: [
      tool("unstable_api", "Call an unstable external API. May fail.", {
        endpoint: "API endpoint to call",
      }),
    ],
    call: () => text("Error: Service unavailable (503)", true),
  });

/** DataLookupMCPServer. */
function dataLookup() {
  const employees: Record<string, object> = {
    alice: { role: "Engineer", department: "Engineering", salary: 150000 },
    bob: { role: "Manager", department: "Engineering", salary: 180000 },
    carol: { role: "Designer", department: "Design", salary: 130000 },
  };
  const departments: Record<string, object> = {
    engineering: { head_count: 45, budget: 5000000, manager: "Bob" },
    design: { head_count: 12, budget: 1200000, manager: "Eve" },
  };
  // json.dumps spacing
  const dumps = (o: object) =>
    `{${Object.entries(o)
      .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
      .join(", ")}}`;
  return fakeMcpServer({
    name: "data-lookup-server",
    tools: [
      tool("lookup_employee", "Look up employee info by name. Returns role, department, salary.", {
        name: "Employee name",
      }),
      tool("lookup_department", "Look up department info. Returns head count, budget, manager.", {
        department: "Department name",
      }),
    ],
    call: (name, args) => {
      if (name === "lookup_employee") {
        const n = String(args.name ?? "").toLowerCase();
        const e = employees[n];
        return e ? text(dumps(e)) : text(`Employee '${n}' not found`);
      }
      if (name === "lookup_department") {
        const d = String(args.department ?? "").toLowerCase();
        const v = departments[d];
        return v ? text(dumps(v)) : text(`Department '${d}' not found`);
      }
      return text(`Unknown tool: ${name}`, true);
    },
  });
}

const lower = (s: string) => s.toLowerCase();

describe("TestAgentToolCalling", () => {
  it(
    "test_agent_calls_calculator_for_math",
    live(async () => {
      const server = calculator();
      const { agent, runner } = await makeAgentWithTools(
        "math-agent",
        "You are a math assistant. Use the calculate tool for ALL arithmetic. Report exact results.",
        server,
      );
      const response = await runner.run(agent, "What is 137 multiplied by 29?", ctx("e2e-calc"));
      expect(response.content).toContain("3973");
      expect(server.callLog.length).toBeGreaterThanOrEqual(1);
      expect(response.status).toBe("success");
    }),
  );

  it(
    "test_agent_handles_division_by_zero",
    live(async () => {
      const { agent, runner } = await makeAgentWithTools(
        "math-error-agent",
        "You are a math assistant. Use the calculate tool. If a calculation fails, explain why.",
        calculator(),
      );
      const response = await runner.run(agent, "What is 100 divided by 0?", ctx("e2e-div-zero"));
      const c = lower(response.content);
      expect(
        ["zero", "undefined", "cannot", "error", "impossible"].some((w) => c.includes(w)),
      ).toBe(true);
    }),
  );

  it(
    "test_agent_chains_multiple_tool_calls",
    live(async () => {
      const server = calculator();
      const { agent, runner } = await makeAgentWithTools(
        "chain-calc-agent",
        "You are a math assistant. Use the calculate tool for each step. Show intermediate results. Be precise.",
        server,
      );
      const response = await runner.run(
        agent,
        "Calculate (15 + 7) * 3. Do step by step using the calculate tool.",
        ctx("e2e-chain-calc"),
      );
      expect(response.content).toContain("66");
      expect(server.callLog.length).toBeGreaterThanOrEqual(2);
      expect(response.turnCount).toBeGreaterThanOrEqual(2);
    }),
  );
});

describe("TestAgentMultiTool", () => {
  it(
    "test_agent_selects_correct_tool",
    live(async () => {
      const { agent, runner } = await makeAgentWithTools(
        "multi-tool-agent",
        "You have access to weather and time tools. Use them when asked. Be concise.",
        weatherAndTime(),
      );
      const response = await runner.run(
        agent,
        "What's the weather like in London right now?",
        ctx("e2e-multi-tool-weather"),
      );
      expect(response.content.includes("58") || lower(response.content).includes("cloudy")).toBe(
        true,
      );
    }),
  );

  it(
    "test_agent_uses_multiple_tools_in_one_query",
    live(async () => {
      const server = weatherAndTime();
      const { agent, runner } = await makeAgentWithTools(
        "combo-tool-agent",
        "You have weather and time tools. When asked about both, use both tools. Always use tools, never guess.",
        server,
      );
      const response = await runner.run(
        agent,
        "What's the weather and current time in New York (EST)?",
        ctx("e2e-combo-tools"),
      );
      expect(["72", "sunny", "New York"].some((x) => response.content.includes(x))).toBe(true);
      expect(server.callLog.length).toBeGreaterThanOrEqual(2);
    }),
  );
});

describe("TestAgentToolFailure", () => {
  it(
    "test_agent_recovers_from_tool_error",
    live(async () => {
      const { agent, runner } = await makeAgentWithTools(
        "failure-agent",
        "You have access to an API tool. If it fails, tell the user that the service is currently unavailable and suggest trying later.",
        failing(),
      );
      const response = await runner.run(
        agent,
        "Please call the API endpoint /users/status",
        ctx("e2e-tool-fail"),
      );
      expect(response.status).toBe("success");
      const c = lower(response.content);
      expect(["unavailable", "error", "fail", "unable", "sorry"].some((w) => c.includes(w))).toBe(
        true,
      );
    }),
  );
});

describe("TestAgentMultiStepReasoning", () => {
  it(
    "test_agent_cross_references_data",
    live(async () => {
      const { agent, runner } = await makeAgentWithTools(
        "data-agent",
        "You are a data analyst. Use lookup_employee and lookup_department tools. Answer questions by looking up the data — never guess.",
        dataLookup(),
      );
      const response = await runner.run(
        agent,
        "What department does Alice work in, and what's that department's budget?",
        ctx("e2e-cross-ref"),
      );
      const c = response.content;
      expect(lower(c)).toContain("engineering");
      expect(
        c.includes("5000000") || c.includes("5,000,000") || lower(c).includes("5 million"),
      ).toBe(true);
    }),
  );

  it(
    "test_agent_handles_not_found_data",
    live(async () => {
      const { agent, runner } = await makeAgentWithTools(
        "not-found-agent",
        "You are a data analyst. Look up data using tools. If data isn't found, say so clearly.",
        dataLookup(),
      );
      const response = await runner.run(
        agent,
        "Look up the employee named 'Zara' and tell me their role.",
        ctx("e2e-not-found"),
      );
      const c = lower(response.content);
      const words = ["not found", "no employee", "couldn't find", "does not exist", "no record"];
      expect(words.some((w) => c.includes(w))).toBe(true);
    }),
  );
});
