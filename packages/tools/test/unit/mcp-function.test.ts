// Ported from tests/unit/tools/test_mcp_function.py @ continuum 2.1.0 (fa2f7de)
// Python generated schemas from type hints; the TS port declares them with zod (spec 04 section 4),
// so the schema-generation classes are rewritten against zod inputs with the same expected schemas.
// `fn(**kwargs)` becomes `fn(args)`.
import { getLogger } from "@shyftlabs/continuum-core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type CallToolResult,
  FunctionTool,
  functionTool,
  MCPError,
  MCPServerFunction,
} from "../../src/index.js";

const text = (r: CallToolResult): string => r.content[0]?.text as string;
const payload = (r: CallToolResult): { error: string; error_type: string } => JSON.parse(text(r));

const addTool = () =>
  functionTool(({ a, b }) => (a as number) + (b as number), {
    name: "add",
    description: "Add two integers.",
    schema: z.object({ a: z.number().int(), b: z.number().int() }),
  });
const greetTool = (title: z.ZodTypeAny = z.string().nullable().optional()) =>
  functionTool(({ name, title: t }) => `${t ?? ""}${name}`, {
    name: "greet",
    schema: z.object({ name: z.string(), title }),
  });

/** Collect WARNINGs from continuum.tools.mcp. */
function capturedMcpWarnings(): { messages: string[]; restore: () => void } {
  const messages: string[] = [];
  const spy = vi.spyOn(getLogger("continuum.tools.mcp"), "warning").mockImplementation((...a) => {
    messages.push(a.map(String).join(" "));
  });
  return { messages, restore: () => spy.mockRestore() };
}

// ---------------------------------------------------------------------------
// functionTool -- schema generation
// ---------------------------------------------------------------------------

describe("TestFunctionToolDecorator", () => {
  it("test_returns_function_tool_instance", () => {
    expect(functionTool(() => "hi", { schema: z.object({ name: z.string() }) })).toBeInstanceOf(
      FunctionTool,
    );
  });

  it("test_name_from_function", () => {
    function myFunc(args: Record<string, unknown>) {
      return args.x;
    }
    expect(functionTool(myFunc, { schema: z.object({ x: z.number().int() }) }).name).toBe("myFunc");
  });

  it("test_description_from_docstring", () => {
    const tool = functionTool(() => 1, { description: "Compute something.", schema: z.object({}) });
    expect(tool.description).toBe("Compute something.");
  });

  it("test_schema_int_param", () => {
    const props = addTool().inputSchema.properties as Record<string, { type: string }>;
    expect(props.a?.type).toBe("integer");
    expect(props.b?.type).toBe("integer");
  });

  it("test_schema_str_param", () => {
    const tool = functionTool(({ msg }) => msg, { schema: z.object({ msg: z.string() }) });
    expect((tool.inputSchema.properties as Record<string, unknown>).msg).toEqual({
      type: "string",
    });
  });

  it("test_schema_bool_param", () => {
    const tool = functionTool(({ flag }) => !flag, { schema: z.object({ flag: z.boolean() }) });
    expect((tool.inputSchema.properties as Record<string, unknown>).flag).toEqual({
      type: "boolean",
    });
  });

  it("test_schema_float_param", () => {
    const tool = functionTool(({ factor }) => factor, { schema: z.object({ factor: z.number() }) });
    expect((tool.inputSchema.properties as Record<string, unknown>).factor).toEqual({
      type: "number",
    });
  });

  it("test_optional_param_not_required", () => {
    const required = greetTool().inputSchema.required as string[];
    expect(required).toContain("name");
    expect(required).not.toContain("title");
  });

  it("test_no_type_hint_falls_back_to_open_schema", () => {
    const w = capturedMcpWarnings();
    try {
      const tool = functionTool((args) => String(args.x), { name: "mystery" });
      expect(tool.inputSchema).toEqual({ type: "object" });
    } finally {
      w.restore();
    }
  });

  it("test_no_docstring_empty_description", () => {
    expect(addTool().description).toBe("Add two integers.");
    expect(functionTool(() => 1, { schema: z.object({}) }).description).toBe("");
  });
});

// ---------------------------------------------------------------------------
// MCPServerFunction -- listTools and callTool
// ---------------------------------------------------------------------------

describe("TestMCPServerFunction", () => {
  const server = () => new MCPServerFunction("math", [addTool()]);

  it("test_list_tools_returns_registered", async () => {
    expect((await server().listTools()).map((t) => t.name)).toContain("add");
  });

  it("test_call_tool_sync_function", async () => {
    const result = await server().callTool("add", { a: 3, b: 4 });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(text(result))).toBe(7);
  });

  it("test_call_tool_async_function", async () => {
    const fetchTool = functionTool(async ({ url }) => `fetched:${url}`, {
      name: "fetch",
      schema: z.object({ url: z.string() }),
    });
    const result = await new MCPServerFunction("web", [fetchTool]).callTool("fetch", {
      url: "http://example.com",
    });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain("fetched:http://example.com");
  });

  it("test_call_tool_unknown_raises", async () => {
    await expect(server().callTool("nonexistent", {})).rejects.toBeInstanceOf(MCPError);
  });

  it("test_call_tool_string_result_not_json_encoded", async () => {
    const greet = functionTool(({ name }) => `Hello, ${name}`, {
      name: "greet",
      schema: z.object({ name: z.string() }),
    });
    const result = await new MCPServerFunction("greet_srv", [greet]).callTool("greet", {
      name: "Alice",
    });
    expect(text(result)).toBe("Hello, Alice");
  });

  it("test_plain_callable_accepted", async () => {
    const w = capturedMcpWarnings();
    try {
      function multiply(args: Record<string, unknown>) {
        return (args.a as number) * (args.b as number);
      }
      const s = new MCPServerFunction("calc", [multiply]);
      expect((await s.listTools()).some((t) => t.name === "multiply")).toBe(true);
      const result = await s.callTool("multiply", { a: 3, b: 4 });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(text(result))).toBe(12);
    } finally {
      w.restore();
    }
  });

  it("test_dict_format_accepted", async () => {
    const s = new MCPServerFunction("custom", [
      { name: "ping", description: "Ping tool", fn: () => "pong", inputSchema: { type: "object" } },
    ]);
    expect((await s.listTools()).some((t) => t.name === "ping")).toBe(true);
  });

  it("test_function_tool_dataclass_accepted", async () => {
    const ft = new FunctionTool({
      name: "raw",
      fn: () => "raw_result",
      description: "Raw tool",
      inputSchema: { type: "object" },
    });
    const s = new MCPServerFunction("raw_srv", [ft]);
    expect((await s.listTools()).some((t) => t.name === "raw")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isError envelope -- function raises -> isError=true in result
// ---------------------------------------------------------------------------

describe("TestIsErrorEnvelope", () => {
  const failing = (name: string, error: Error) =>
    new MCPServerFunction("err_srv", [
      functionTool(
        () => {
          throw error;
        },
        { name, schema: z.object({ x: z.any().optional() }) },
      ),
    ]);

  it("test_exception_returns_is_error", async () => {
    const result = await failing("explode", new Error("boom")).callTool("explode", { x: 1 });
    expect(result.isError).toBe(true);
  });

  it("test_error_envelope_contains_message", async () => {
    const s = failing("broken", new Error("something went wrong"));
    const p = payload(await s.callTool("broken", { x: "input" }));
    expect(p).toHaveProperty("error");
    expect(p.error).toContain("something went wrong");
  });

  it("test_error_envelope_contains_error_type", async () => {
    const s = failing("typed_fail", new TypeError("wrong type"));
    expect(payload(await s.callTool("typed_fail", { x: 1 })).error_type).toBe("TypeError");
  });
});

// ---------------------------------------------------------------------------
// Argument validation at the in-process boundary (security finding F5)
// ---------------------------------------------------------------------------

describe("TestArgumentValidationRejectsWrongTypes", () => {
  const sqlServer = () => {
    const calls: unknown[] = [];
    const runSql = functionTool(
      ({ query }) => {
        calls.push(query);
        return "ok";
      },
      { name: "run_sql", description: "Run a query.", schema: z.object({ query: z.string() }) },
    );
    return { server: new MCPServerFunction("db", [runSql]), calls };
  };
  const single = (name: string, field: z.ZodTypeAny) =>
    new MCPServerFunction("s", [
      functionTool((args) => Object.values(args)[0], { name, schema: z.object({ v: field }) }),
    ]);

  it("test_dict_for_declared_string_is_rejected", async () => {
    const { server } = sqlServer();
    expect((await server.callTool("run_sql", { query: { not: "a string" } })).isError).toBe(true);
  });

  it("test_rejected_call_never_reaches_the_function_body", async () => {
    const { server, calls } = sqlServer();
    await server.callTool("run_sql", { query: { not: "a string" } });
    expect(calls).toEqual([]);
  });

  it("test_valid_string_still_reaches_the_function_body", async () => {
    const { server, calls } = sqlServer();
    expect((await server.callTool("run_sql", { query: "SELECT 1" })).isError).not.toBe(true);
    expect(calls).toEqual(["SELECT 1"]);
  });

  it("test_error_envelope_names_the_offending_parameter", async () => {
    const { server } = sqlServer();
    expect(payload(await server.callTool("run_sql", { query: 123 })).error).toContain("query");
  });

  it("test_error_type_identifies_an_argument_error", async () => {
    const { server } = sqlServer();
    expect(payload(await server.callTool("run_sql", { query: 123 })).error_type).toBe(
      "ToolArgumentError",
    );
  });

  it("test_string_for_declared_integer_is_rejected", async () => {
    const s = single("repeat", z.number().int());
    expect((await s.callTool("repeat", { v: "3" })).isError).toBe(true);
  });

  it("test_bool_for_declared_integer_is_rejected", async () => {
    const s = single("repeat", z.number().int());
    expect((await s.callTool("repeat", { v: true })).isError).toBe(true);
  });

  it("test_integer_for_declared_number_is_accepted", async () => {
    const s = single("scale", z.number());
    expect((await s.callTool("scale", { v: 3 })).isError).not.toBe(true);
  });

  it("test_integer_for_declared_boolean_is_rejected", async () => {
    const s = single("toggle", z.boolean());
    expect((await s.callTool("toggle", { v: 1 })).isError).toBe(true);
  });

  it("test_object_for_declared_array_is_rejected", async () => {
    const s = single("pick", z.array(z.number()));
    expect((await s.callTool("pick", { v: { a: 1 } })).isError).toBe(true);
  });

  it("test_array_for_declared_object_is_rejected", async () => {
    const s = single("store", z.record(z.number()));
    expect((await s.callTool("store", { v: [1, 2] })).isError).toBe(true);
  });
});

describe("TestArgumentValidationRequiredAndUnknownKeys", () => {
  const math = () => new MCPServerFunction("math", [addTool()]);

  it("test_missing_required_parameter_is_rejected", async () => {
    const result = await math().callTool("add", { a: 1 });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toContain("b");
  });

  it("test_unknown_parameter_is_rejected", async () => {
    const result = await math().callTool("add", { a: 1, b: 2, sudo: true });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toContain("sudo");
  });

  it("test_omitted_optional_parameter_is_accepted", async () => {
    const s = new MCPServerFunction("s", [greetTool()]);
    expect((await s.callTool("greet", { name: "Alice" })).isError).not.toBe(true);
  });

  it("test_none_for_optional_parameter_is_accepted", async () => {
    const s = new MCPServerFunction("s", [greetTool()]);
    expect((await s.callTool("greet", { name: "Alice", title: null })).isError).not.toBe(true);
  });

  it("test_wrong_type_for_optional_parameter_is_rejected", async () => {
    const s = new MCPServerFunction("s", [greetTool()]);
    expect((await s.callTool("greet", { name: "Alice", title: 7 })).isError).toBe(true);
  });

  it("test_var_keyword_function_still_accepts_extra_keys", async () => {
    // `**rest` is `.passthrough()`: the developer opted into open arguments.
    const flexible = functionTool(({ a, ...rest }) => (a as number) + Object.keys(rest).length, {
      name: "flexible",
      schema: z.object({ a: z.number().int() }).passthrough(),
    });
    const s = new MCPServerFunction("s", [flexible]);
    expect((await s.callTool("flexible", { a: 1, anything: "goes" })).isError).not.toBe(true);
  });

  it("test_unhintable_parameter_accepts_any_value", async () => {
    const w = capturedMcpWarnings();
    try {
      const mystery = functionTool(({ x }) => String(x), {
        name: "mystery",
        schema: z.object({ x: z.any() }),
      });
      const s = new MCPServerFunction("s", [mystery]);
      for (const value of [{ a: 1 }, [1], "s", 3, true, null]) {
        expect((await s.callTool("mystery", { x: value })).isError, String(value)).not.toBe(true);
      }
    } finally {
      w.restore();
    }
  });
});

describe("TestArgumentValidationHonoursHandWrittenSchemas", () => {
  it("test_hand_written_schema_is_enforced", async () => {
    const ft = new FunctionTool({
      name: "format_currency",
      fn: (args) => `$${(args.amount as number).toFixed(2)}`,
      description: "Format USD",
      inputSchema: {
        type: "object",
        properties: { amount: { type: "number" } },
        required: ["amount"],
      },
    });
    const s = new MCPServerFunction("money", [ft]);
    expect((await s.callTool("format_currency", { amount: "lots" })).isError).toBe(true);
    expect((await s.callTool("format_currency", {})).isError).toBe(true);
    expect((await s.callTool("format_currency", { amount: 5 })).isError).not.toBe(true);
  });

  it("test_bare_object_schema_constrains_nothing", async () => {
    const s = new MCPServerFunction("custom", [
      { name: "ping", description: "Ping", fn: () => "pong", inputSchema: { type: "object" } },
    ]);
    expect((await s.callTool("ping", { whatever: [1, 2, 3] })).isError).not.toBe(true);
  });

  it("test_additional_properties_true_allows_unknown_keys", async () => {
    const ft = new FunctionTool({
      name: "open_tool",
      fn: () => "ok",
      inputSchema: {
        type: "object",
        properties: { a: { type: "integer" } },
        additionalProperties: true,
      },
    });
    const s = new MCPServerFunction("s", [ft]);
    expect((await s.callTool("open_tool", { a: 1, extra: "fine" })).isError).not.toBe(true);
  });

  it("test_enum_membership_is_enforced", async () => {
    const ft = new FunctionTool({
      name: "set_mode",
      fn: (args) => args.mode,
      inputSchema: {
        type: "object",
        properties: { mode: { type: "string", enum: ["read", "write"] } },
        required: ["mode"],
      },
    });
    const s = new MCPServerFunction("s", [ft]);
    expect((await s.callTool("set_mode", { mode: "admin" })).isError).toBe(true);
    expect((await s.callTool("set_mode", { mode: "read" })).isError).not.toBe(true);
  });

  it("test_none_arguments_treated_as_empty", async () => {
    const nullary = functionTool(() => "ran", { name: "nullary", schema: z.object({}) });
    const result = await new MCPServerFunction("s", [nullary]).callTool("nullary", null);
    expect(result.isError).not.toBe(true);
  });
});
