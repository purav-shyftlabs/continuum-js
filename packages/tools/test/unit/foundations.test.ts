// TS-only: generated-data invariants for the 04-WP1 foundations (spec 04 sections 3.1-3.3). Byte
// parity with Python is checked by the golden cases in conformance/fixtures/tools.
import { getLogger, maskValue, OrchestratorError, pyLen } from "@shyftlabs/continuum-core";
import { stripHiddenChars } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  buildNamespacedToolName,
  cleanTool,
  createStaticToolFilter,
  ensureStrictJsonSchema,
  MCPConnectionError,
  MCPError,
  MCPServerUnreviewedError,
  MCPToolArtifact,
  MCPToolError,
  normalizeSchemaForLlm,
  RunArtifacts,
  sanitizeNameComponent,
  ToolArgumentError,
  ToolChangeEvent,
  ToolContextConfig,
  ToolContextState,
  ToolContextVariable,
  ToolError,
  toolDigest,
  validateArgumentsAgainstSchema,
} from "../../src/index.js";

const PROVIDER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const HIDDEN = ["\u200b", "\u202e", "\u{e0041}", "\x07", "\x85", "\ufe0f", "\u2066", "\ufeff"];

const toolNameArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,40}$/);
const textArb = fc.string({ unit: "grapheme", maxLength: 30 });
const hiddenTextArb = fc
  .array(fc.oneof(textArb, fc.constantFrom(...HIDDEN)), { maxLength: 6 })
  .map((parts) => parts.join(""));
const jsonArb = fc.jsonValue({ maxDepth: 3 }) as fc.Arbitrary<unknown>;

const strings = (v: unknown): string[] =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.flatMap(strings)
      : v && typeof v === "object"
        ? Object.values(v).flatMap(strings)
        : [];

describe("naming", () => {
  it("sanitized components are provider-safe, trimmed and idempotent", () => {
    fc.assert(
      fc.property(textArb, (name) => {
        const s = sanitizeNameComponent(name);
        expect(s).toMatch(/^([a-zA-Z0-9-]([a-zA-Z0-9_-]*[a-zA-Z0-9-])?)?$/);
        expect(sanitizeNameComponent(s)).toBe(s);
      }),
    );
  });

  it("keys keep the tool name, fit 64 characters and are provider-valid", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), toolNameArb, (server, tool) => {
        const key = buildNamespacedToolName(server, tool);
        expect(key.endsWith(`__${tool}`)).toBe(true);
        expect(key).toMatch(PROVIDER_NAME_RE);
        expect(buildNamespacedToolName(server, tool)).toBe(key);
      }),
    );
  });

  it("an over-long tool name is prefixed but never shortened, with a warning", () => {
    const warning = vi
      .spyOn(getLogger("continuum.tools.util"), "warning")
      .mockImplementation(() => {});
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{62,80}$/), textArb, (tool, server) => {
        warning.mockClear();
        expect(buildNamespacedToolName(server, tool)).toBe(
          `${sanitizeNameComponent(server)}__${tool}`,
        );
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("leaves no room"), tool, 64);
      }),
    );
  });
});

describe("hardening", () => {
  const toolArb = fc.record({
    name: toolNameArb,
    description: fc.option(hiddenTextArb, { nil: null }),
    inputSchema: fc.dictionary(hiddenTextArb, fc.oneof(hiddenTextArb, jsonArb), { maxKeys: 4 }),
  });

  it("cleaning removes every hidden character from values, keeps keys, never mutates", () => {
    fc.assert(
      fc.property(toolArb, (tool) => {
        const before = structuredClone(tool);
        const cleaned = cleanTool(tool);
        expect(tool).toEqual(before);
        for (const s of strings({ d: cleaned.description, s: cleaned.inputSchema })) {
          expect(stripHiddenChars(s)).toBe(s);
        }
        expect(Object.keys(cleaned.inputSchema)).toEqual(Object.keys(tool.inputSchema));
        const original = strings({ d: tool.description, s: tool.inputSchema });
        if (original.every((x) => stripHiddenChars(x) === x)) {
          expect(cleaned).toBe(tool);
        }
      }),
    );
  });

  it("the digest is sha256 hex, ignores key order and the description None/'' split", () => {
    fc.assert(
      fc.property(toolArb, (tool) => {
        const digest = toolDigest(tool);
        expect(digest).toMatch(/^[0-9a-f]{64}$/);
        const reversed = Object.fromEntries(Object.entries(tool.inputSchema).reverse());
        expect(toolDigest({ ...tool, inputSchema: reversed })).toBe(digest);
        if (!tool.description) expect(toolDigest({ ...tool, description: "" })).toBe(digest);
      }),
    );
  });
});

// A JSON-Schema-like tree: objects with properties, arrays, composites, enums, bare nodes.
const { schema: schemaArb } = fc.letrec<{ schema: Record<string, unknown> }>((tie) => ({
  schema: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.constantFrom({}, { type: "string" }, { enum: ["a", 1] }, { description: "d" }),
    fc.record({ type: fc.constant("array"), items: tie("schema") }, { requiredKeys: ["type"] }),
    fc.record(
      {
        type: fc.constant("object"),
        properties: fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), tie("schema"), {
          maxKeys: 3,
        }),
        additionalProperties: fc.oneof(fc.boolean(), tie("schema")),
      },
      { requiredKeys: [] },
    ),
    fc.record({ anyOf: fc.array(tie("schema"), { maxLength: 3 }) }),
    fc.record({ not: tie("schema") }),
  ),
}));

function nodes(schema: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(schema)) for (const s of schema) nodes(s, out);
  else if (schema && typeof schema === "object") {
    const s = schema as Record<string, unknown>;
    out.push(s);
    for (const key of ["items", "additionalProperties", "anyOf", "not"]) nodes(s[key], out);
    for (const p of Object.values((s.properties ?? {}) as object)) nodes(p, out);
  }
  return out;
}

describe("schema normalisation", () => {
  it("is idempotent, pure, and every array has items and every object properties", () => {
    fc.assert(
      fc.property(schemaArb, fc.boolean(), (schema, strict) => {
        const before = structuredClone(schema);
        const out = normalizeSchemaForLlm(schema, strict);
        expect(schema).toEqual(before);
        expect(normalizeSchemaForLlm(out, strict)).toEqual(out);
        for (const node of nodes(out)) {
          if (node.type === "array")
            expect(Object.keys(node.items as object).length).toBeGreaterThan(0);
          if (node.type === "object") {
            expect(node.properties).toBeTypeOf("object");
            if (strict) expect(node).toHaveProperty("additionalProperties");
          }
        }
      }),
    );
  });

  it("strict mode equals ensureStrictJsonSchema; non-objects pass through", () => {
    fc.assert(
      fc.property(schemaArb, (schema) => {
        expect(ensureStrictJsonSchema(schema)).toEqual(normalizeSchemaForLlm(schema, true));
      }),
    );
    for (const v of [null, 3, "s", [1]]) expect(normalizeSchemaForLlm(v)).toBe(v);
  });
});

describe("argument validation", () => {
  const typed: [string, fc.Arbitrary<unknown>][] = [
    ["string", fc.string()],
    ["integer", fc.integer()],
    ["number", fc.double({ noNaN: true, noDefaultInfinity: true })],
    ["boolean", fc.boolean()],
    ["array", fc.array(fc.integer(), { maxLength: 3 })],
    ["object", fc.dictionary(fc.string(), fc.integer(), { maxKeys: 2 })],
  ];
  const caseArb = fc
    .uniqueArray(
      fc.tuple(fc.stringMatching(/^[a-z]{1,8}$/), fc.integer({ min: 0, max: typed.length - 1 })),
      { maxLength: 5, selector: ([n]: [string, number]) => n },
    )
    .chain((props) =>
      fc.tuple(
        fc.constant(props),
        fc.tuple(...props.map(([, t]) => (typed[t] as [string, fc.Arbitrary<unknown>])[1])),
      ),
    );

  it("arguments of the declared types pass; an undeclared key is rejected by name", () => {
    fc.assert(
      fc.property(caseArb, fc.stringMatching(/^[A-Z]{1,8}$/), ([props, values], extra) => {
        const schema = {
          type: "object",
          properties: Object.fromEntries(
            props.map(([n, t]) => [n, { type: (typed[t] as [string, unknown])[0] }]),
          ),
          required: props.map(([n]) => n),
        };
        const args = Object.fromEntries(props.map(([n], i) => [n, values[i]]));
        validateArgumentsAgainstSchema(schema, args, { toolName: "t" });
        expect(() =>
          validateArgumentsAgainstSchema(schema, { ...args, [extra]: 1 }, { toolName: "t" }),
        ).toThrow(
          expect.objectContaining({
            name: "ToolArgumentError",
            message: `Tool 't' received unknown argument(s): ${extra}. Accepted: ${Object.keys(schema.properties).sort().join(", ") || "(none)"}`,
          }),
        );
      }),
    );
  });

  it("a non-object schema validates everything; non-object arguments are named by Python type", () => {
    fc.assert(
      fc.property(jsonArb, (args) => {
        validateArgumentsAgainstSchema(null, args, { toolName: "t" });
        if (args !== null && typeof args === "object" && !Array.isArray(args)) return;
        expect(() => validateArgumentsAgainstSchema({}, args, { toolName: "t" })).toThrow(
          /^Tool 't' expects an object of arguments, got (NoneType|str|int|float|bool|list)$/,
        );
      }),
    );
  });
});

describe("ToolContextState", () => {
  const opArb = fc.record({
    ns: fc.constantFrom("shop", "orders", "auth"),
    name: fc.constantFrom("session_id", "token", "user_id", "cart"),
    value: fc.oneof(fc.stringMatching(/^[\w .:-]{0,80}$/), fc.integer(), fc.boolean()),
    scope: fc.constantFrom("session" as const, "run" as const),
    sensitive: fc.boolean(),
  });

  it("toDict masks sensitive strings only; fromDict reads back what toDict wrote", () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 12 }), (ops) => {
        const state = new ToolContextState();
        const last = new Map<string, (typeof ops)[number]>();
        for (const op of ops) {
          state.set(op.ns, op.name, op.value, op.scope, op.sensitive);
          last.set(`${op.ns}/${op.name}`, op);
        }
        const dict = state.toDict();
        for (const op of last.values()) {
          const stored = dict.variables[op.ns]?.[op.name];
          const masked = op.sensitive && typeof op.value === "string";
          expect(stored).toBe(masked ? maskValue(op.value as string) : op.value);
          expect(dict.metadata[op.ns]?.[op.name]).toEqual({
            scope: op.scope,
            sensitive: op.sensitive,
          });
        }
        expect(ToolContextState.fromDict(JSON.parse(JSON.stringify(dict))).toDict()).toEqual(
          JSON.parse(JSON.stringify(state.toDict())),
        );
        // Prompt text: no sensitive variable, every value at most 50 code points.
        for (const line of (state.toPromptContext() ?? "").split("\n").slice(1)) {
          if (!line.startsWith("    ")) continue;
          const name = line.slice(4, line.indexOf(": "));
          expect(pyLen(line.slice(line.indexOf(": ") + 2))).toBeLessThanOrEqual(50);
          expect([...last.values()].some((o) => o.name === name && !o.sensitive)).toBe(true);
        }
        state.clearRunScoped();
        for (const op of last.values()) {
          expect(state.has(op.ns, op.name)).toBe(op.scope === "session");
        }
      }),
    );
  });

  it("mergeFrom lets the other state win and isEmpty tracks content", () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 6 }), fc.array(opArb, { maxLength: 6 }), (a, b) => {
        const [x, y] = [new ToolContextState(), new ToolContextState()];
        for (const op of a) x.set(op.ns, op.name, op.value);
        for (const op of b) y.set(op.ns, op.name, op.value);
        x.mergeFrom(y);
        for (const op of b) expect(x.get(op.ns, op.name)).toBe(y.get(op.ns, op.name));
        expect(x.isEmpty()).toBe(a.length + b.length === 0);
      }),
    );
  });
});

describe("context config, artifacts, events, filters", () => {
  it("explicit variables decide capture/injection; otherwise the common set does", () => {
    fc.assert(
      fc.property(
        fc.option(fc.array(toolNameArb, { maxLength: 3 }), { nil: null }),
        toolNameArb,
        fc.boolean(),
        (tools, tool, auto) => {
          const cfg = new ToolContextConfig({
            variables: [
              new ToolContextVariable({
                name: "cart",
                captureFrom: tools,
                injectInto: tools,
                scope: "run",
              }),
            ],
            autoCaptureCommon: auto,
          });
          const listed = tools === null || tools.includes(tool);
          expect(cfg.shouldCapture(tool, "cart")).toBe(listed);
          expect(cfg.shouldInject(tool, "cart")).toBe(listed);
          expect(cfg.getScope("cart")).toBe("run");
          expect(cfg.shouldCapture(tool, "session_id")).toBe(auto);
          expect(cfg.shouldCapture(tool, "merchant_id")).toBe(false);
          expect(cfg.shouldInject(tool, "anything")).toBe(auto);
          expect(cfg.getScope("anything")).toBe("session");
        },
      ),
    );
  });

  it("artifacts round-trip through toDict/fromDict and merge structured data in order", () => {
    const artifactArb = fc.record({
      toolName: toolNameArb,
      serverName: toolNameArb,
      meta: fc.option(
        fc.dictionary(
          fc.constantFrom("openai/outputTemplate", "openai/widgetAccessible", "x/y"),
          fc.string(),
        ),
        { nil: null },
      ),
      structuredContent: fc.option(fc.dictionary(fc.string(), fc.integer()), { nil: null }),
      timestamp: fc.date({ min: new Date(0), max: new Date(4e12), noInvalidDate: true }),
      latencyMs: fc.double({ min: 0, max: 1e6, noNaN: true }),
    });
    fc.assert(
      fc.property(fc.array(artifactArb, { maxLength: 4 }), (inits) => {
        const run = new RunArtifacts({ runId: "r" });
        for (const init of inits) run.addArtifact(new MCPToolArtifact(init));
        expect(RunArtifacts.fromDict(run.toDict()).toDict()).toEqual(run.toDict());
        expect(run.getStructuredData()).toEqual(
          Object.assign({}, ...inits.map((i) => i.structuredContent ?? {})),
        );
        for (const a of run.toolArtifacts) {
          expect(a.hasWidget()).toBe(
            Object.keys(a.meta ?? {}).some((k) => k.startsWith("openai/")),
          );
          expect(a.toDict().timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/);
        }
        expect(run.isEmpty()).toBe(inits.length === 0);
      }),
    );
  });

  it("events are truthy only with a change; static filters only carry what was given", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("changed", "added", "removed", "unreviewed"), { maxLength: 3 }),
        (kinds) => {
          const init = Object.fromEntries(kinds.map((k) => [k, ["t"]]));
          expect(new ToolChangeEvent({ serverName: "s", ...init }).hasChanges()).toBe(
            kinds.length > 0,
          );
        },
      ),
    );
    expect(createStaticToolFilter()).toBeNull();
    expect(createStaticToolFilter({ blockedToolNames: [] })).toEqual({ blockedToolNames: [] });
  });
});

describe("exceptions", () => {
  const TABLE: [typeof ToolError, string, string][] = [
    [ToolError, "Tool error", "TOOL_ERROR"],
    [MCPError, "MCP error", "MCP_ERROR"],
    [MCPConnectionError, "MCP connection error", "MCP_CONNECTION_ERROR"],
    [MCPToolError, "MCP tool error", "MCP_TOOL_ERROR"],
    [
      MCPServerUnreviewedError,
      "MCP server tool catalogue has not been reviewed",
      "MCP_SERVER_UNREVIEWED",
    ],
    [ToolArgumentError, "Tool argument does not match the declared schema", "TOOL_ARGUMENT_ERROR"],
  ];

  it.each(TABLE)("%o has the Python name, default message and code", (Cls, message, code) => {
    const e = new Cls();
    expect(e).toBeInstanceOf(OrchestratorError);
    expect(e.name).toBe(Cls.name);
    expect([e.message, e.errorCode]).toEqual([message, code]);
  });

  it("hierarchy: unreviewed is not a connection error, argument errors are not MCP errors", () => {
    expect(new MCPServerUnreviewedError()).not.toBeInstanceOf(MCPConnectionError);
    expect(new MCPServerUnreviewedError()).toBeInstanceOf(MCPError);
    expect(new ToolArgumentError()).not.toBeInstanceOf(MCPError);
  });

  it("server and tool names fold into context only when given; commands never do", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string(), { nil: null }),
        fc.option(fc.string(), { nil: null }),
        fc.dictionary(fc.stringMatching(/^[a-z]{1,5}$/), fc.integer(), { maxKeys: 2 }),
        fc.string(),
        (serverName, toolName, context, commands) => {
          const e = new MCPServerUnreviewedError("m", {
            serverName,
            toolName,
            context: { ...context },
            commands,
          });
          const expected: Record<string, unknown> = { ...context };
          if (serverName) expected.server_name = serverName;
          if (toolName) expected.tool_name = toolName;
          expect(e.context).toEqual(expected);
          expect(e.commands).toBe(commands);
        },
      ),
    );
  });
});
