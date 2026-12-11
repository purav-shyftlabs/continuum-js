// Ported from tests/unit/tools/test_mcp_function.py @ continuum 2.1.0 (fa2f7de)
// The schema-degradation classes (split from mcp-function.test.ts to stay under 500 lines).
// Python generated schemas from type hints; the TS port declares them with zod (spec 04 section 4),
// so the schema-generation classes are rewritten against zod inputs with the same expected schemas.
// `fn(**kwargs)` becomes `fn(args)`.
import { getLogger } from "@shyftlabs/continuum-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type CallToolResult,
  functionTool,
  MCPServerFunction,
  zodToToolSchema,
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
// Loud degradation for parameters that cannot be expressed to the model
// ---------------------------------------------------------------------------

describe("TestUnhintableParameterWarning", () => {
  let w: ReturnType<typeof capturedMcpWarnings>;
  beforeEach(() => {
    w = capturedMcpWarnings();
  });
  afterEach(() => w.restore());

  const runSql = () =>
    functionTool(() => "ok", {
      name: "run_sql",
      description: "Run a query.",
      schema: z.object({ query: z.string(), conn: z.any() }),
    });

  it("test_warns_naming_tool_and_parameter", () => {
    runSql();
    const joined = w.messages.join("\n");
    expect(joined).toContain("run_sql");
    expect(joined).toContain("conn");
  });

  it("test_warning_does_not_name_the_hintable_parameter", () => {
    runSql();
    expect(w.messages.join("\n")).not.toContain("query");
  });

  it("test_fully_hinted_function_warns_nothing", () => {
    addTool();
    expect(w.messages).toEqual([]);
  });

  it("test_unhinted_parameter_also_warns", () => {
    functionTool(({ x }) => String(x), { name: "mystery", schema: z.object({ x: z.unknown() }) });
    expect(w.messages.some((m) => m.includes("mystery") && m.includes("x"))).toBe(true);
  });

  it("test_schema_still_reports_the_parameter_as_required", () => {
    const schema = runSql().inputSchema;
    expect((schema.properties as Record<string, unknown>).conn).toEqual({});
    expect(schema.required).toContain("conn");
  });
});

// ---------------------------------------------------------------------------
// Schema generation must not degrade more than it has to
// ---------------------------------------------------------------------------

describe("TestPep604UnionsAreExpressed", () => {
  // Python's `str | None` / `Optional[str]` are zod's `.nullable()`, `.optional()` and
  // `z.union([..., z.null()])`; all must produce the same schema.
  it("test_pep604_optional_gets_the_underlying_type", () => {
    expect((greetTool().inputSchema.properties as Record<string, unknown>).title).toEqual({
      type: "string",
    });
  });

  it("test_pep604_optional_is_not_required", () => {
    const tool = greetTool(z.string().nullable());
    expect(tool.inputSchema.required ?? []).not.toContain("title");
  });

  it("test_pep604_matches_typing_optional", () => {
    const modern = zodToToolSchema(z.object({ x: z.union([z.number().int(), z.null()]) }));
    const legacy = zodToToolSchema(z.object({ x: z.number().int().nullable().default(null) }));
    expect(modern).toEqual(legacy);
  });

  it("test_pep604_multi_member_union_stays_open", () => {
    const w = capturedMcpWarnings();
    try {
      const schema = zodToToolSchema(z.object({ x: z.union([z.number().int(), z.string()]) }));
      expect((schema.properties as Record<string, unknown>).x).toEqual({});
    } finally {
      w.restore();
    }
  });

  it("test_pep604_optional_is_then_enforced", async () => {
    const s = new MCPServerFunction("s", [greetTool(z.union([z.string(), z.null()]))]);
    expect((await s.callTool("greet", { name: "A", title: 7 })).isError).toBe(true);
    expect((await s.callTool("greet", { name: "A", title: "Dr" })).isError).not.toBe(true);
    expect((await s.callTool("greet", { name: "A", title: null })).isError).not.toBe(true);
  });
});

describe("TestOneUnresolvableAnnotationCostsOnlyItself", () => {
  // Python lost a whole hint dict to one unresolvable annotation. The zod analogue: one field
  // with no JSON type (a Date) must cost only itself.
  const report = () =>
    functionTool(({ title, count, when }) => `${title}:${count}:${when}`, {
      name: "report",
      schema: z.object({ title: z.string(), count: z.number().int(), when: z.date() }),
    });
  let w: ReturnType<typeof capturedMcpWarnings>;
  beforeEach(() => {
    w = capturedMcpWarnings();
  });
  afterEach(() => w.restore());

  it("test_resolvable_parameters_keep_their_types", () => {
    const props = report().inputSchema.properties as Record<string, unknown>;
    expect(props.title).toEqual({ type: "string" });
    expect(props.count).toEqual({ type: "integer" });
  });

  it("test_unresolvable_parameter_falls_back_alone", () => {
    expect((report().inputSchema.properties as Record<string, unknown>).when).toEqual({});
  });

  it("test_warning_names_only_the_unresolvable_parameter", () => {
    report();
    const joined = w.messages.join("\n");
    expect(joined).toContain("when");
    expect(joined).not.toContain("title");
    expect(joined).not.toContain("count");
  });

  it("test_recovered_types_are_enforced", async () => {
    const s = new MCPServerFunction("s", [report()]);
    const bad = await s.callTool("report", { title: 1, count: 2, when: "now" });
    expect(bad.isError).toBe(true);
    expect(payload(bad).error).toContain("title");
  });
});
