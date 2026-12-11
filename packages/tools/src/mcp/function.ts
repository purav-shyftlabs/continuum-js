// Port of continuum/tools/mcp.py L1723-2115: in-process function tools and MCPServerFunction.
// Python built schemas from type hints; JS has none, so a tool declares a zod object or a JSON
// Schema explicitly (spec 04 section 4).
import { getLogger, isPlainObject, pyJsonDumps, pyRepr, pyStr } from "@shyftlabs/continuum-core";
import { MCPError, ToolArgumentError } from "../exceptions.js";
import { validateArgumentsAgainstSchema } from "../schema.js";
import type { MCPTool, ToolContextConfig } from "../types.js";
import {
  type CallToolResult,
  type GetPromptResult,
  type ListPromptsResult,
  MCPServer,
  type Resource,
} from "./base.js";

const logger = getLogger("continuum.tools.mcp");

/** A tool body: receives the arguments object, returns any JSON-serialisable value (sync or async). */
export type ToolFunction = (args: Record<string, unknown>) => unknown;

/**
 * The zod (v3) schema shape {@link zodToToolSchema} reads. Structural, so zod stays a dev-only
 * dependency. zod v4 schemas (`_zod`) are rejected with a TypeError rather than silently left
 * unvalidated. shortcut: v4 is not read; add `_zod.def` support when a user needs v4.
 */
export interface ZodLike {
  readonly _def: unknown;
}

/** A zod object or a JSON Schema (`{"type": "object", ...}`). */
export type ToolSchema = ZodLike | Record<string, unknown>;

const def = (t: ZodLike): Record<string, unknown> => t._def as Record<string, unknown>;
const typeName = (t: ZodLike): unknown => def(t).typeName;
const isZod = (v: unknown): v is ZodLike =>
  typeof v === "object" && v !== null && "_def" in v && typeof typeName(v as ZodLike) === "string";

const pyError = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

const NULLISH = new Set(["ZodNull", "ZodUndefined"]);
const WRAPPERS = new Set(["ZodOptional", "ZodNullable", "ZodDefault"]);

const options = (t: ZodLike): ZodLike[] => (def(t).options as ZodLike[] | undefined) ?? [];

/** Python's "Optional[X] / X | None is not required": optional, nullable, defaulted or a union with null. */
function isOptional(t: ZodLike): boolean {
  const name = typeName(t) as string;
  if (WRAPPERS.has(name)) return true;
  return name === "ZodUnion" && options(t).some((o) => NULLISH.has(typeName(o) as string));
}

/** One parameter's JSON Schema, Python-shaped; `{}` (open) for anything without a single JSON type. */
function typeToSchema(t: ZodLike): Record<string, unknown> {
  const d = def(t);
  switch (d.typeName) {
    case "ZodOptional":
    case "ZodNullable":
    case "ZodDefault":
      return typeToSchema(d.innerType as ZodLike);
    case "ZodUnion": {
      const rest = options(t).filter((o) => !NULLISH.has(typeName(o) as string));
      return rest.length === 1 ? typeToSchema(rest[0] as ZodLike) : {};
    }
    case "ZodString":
      return { type: "string" };
    case "ZodNumber": {
      const checks = (d.checks as { kind: string }[] | undefined) ?? [];
      return { type: checks.some((c) => c.kind === "int") ? "integer" : "number" };
    }
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodArray":
      return { type: "array" };
    case "ZodObject":
    case "ZodRecord":
      return { type: "object" };
    case "ZodEnum":
      return { type: "string", enum: [...(d.values as string[])] };
    default:
      return {};
  }
}

/** A field's `.describe()` text, read through optional/nullable/default wrappers. */
function descriptionOf(t: ZodLike): string | undefined {
  const d = def(t);
  if (typeof d.description === "string") return d.description;
  return WRAPPERS.has(d.typeName as string) ? descriptionOf(d.innerType as ZodLike) : undefined;
}

/**
 * Convert a zod object to the tool's input schema, shaped as Python's generator emitted it:
 * `{"type": "object", "properties": {...}, "required": [...]}` (`required` omitted when empty,
 * `"additionalProperties": true` for `.passthrough()`/`.catchall()`). A field's `.describe()` text
 * becomes its `description` (TS-only: Python type hints carry none). A required parameter with no
 * expressible schema gets `{}` and a WARNING naming it.
 */
export function zodToToolSchema(schema: ZodLike, toolName = "unknown"): Record<string, unknown> {
  const d = def(schema);
  if (d.typeName !== "ZodObject" || typeof d.shape !== "function") {
    throw new TypeError("zodToToolSchema expects a zod object schema (z.object({...}))");
  }
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const unexpressible: string[] = [];
  for (const [name, field] of Object.entries(d.shape() as Record<string, ZodLike>)) {
    const prop = typeToSchema(field);
    const description = descriptionOf(field);
    if (description !== undefined) prop.description = description;
    Object.defineProperty(properties, name, { value: prop, enumerable: true, writable: true });
    if (!isOptional(field)) {
      required.push(name);
      if (prop.type === undefined && prop.enum === undefined) unexpressible.push(name);
    }
  }
  const out: Record<string, unknown> = { type: "object", properties };
  if (required.length > 0) out.required = required;
  const catchall = d.catchall === undefined ? undefined : typeName(d.catchall as ZodLike);
  if (d.unknownKeys === "passthrough" || (catchall !== undefined && catchall !== "ZodNever")) {
    out.additionalProperties = true;
  }
  if (unexpressible.length > 0) {
    // The {} fallback is truthful about requiredness; the developer is told, at registration.
    logger.warning(
      "Tool '%s': required parameter(s) %s have no schema this generator can express, so the model is shown an open {} schema and asked to invent a value. Either declare them with a type the model can satisfy (string/number/integer/boolean/array/object), or -- if they hold process-local state such as a connection or a client -- keep them out of the model's reach entirely by binding them before registration (a closure) or supplying them via ToolContextConfig capture/inject.",
      toolName,
      unexpressible.join(", "),
    );
  }
  return out;
}

/** Constructor fields of {@link FunctionTool}. */
export interface FunctionToolInit {
  name: string;
  fn: ToolFunction;
  description?: string;
  /** JSON Schema for the arguments; defaults to an open `{"type": "object"}`. */
  inputSchema?: Record<string, unknown>;
}

/** A single function exposed as an MCP-compatible tool. */
export class FunctionTool {
  name: string;
  fn: ToolFunction;
  description: string;
  inputSchema: Record<string, unknown>;

  constructor(init: FunctionToolInit) {
    this.name = init.name;
    this.fn = init.fn;
    this.description = init.description ?? "";
    this.inputSchema = init.inputSchema ?? { type: "object" };
  }
}

/** Options of {@link functionTool}. */
export interface FunctionToolOptions {
  /** Tool name; defaults to `fn.name`. */
  name?: string;
  /** Description passed to the LLM; defaults to "". */
  description?: string;
  /** A zod object or a JSON Schema; without one the schema is open and a WARNING is logged. */
  schema?: ToolSchema | null;
}

const warnedSchemaless = new WeakSet<ToolFunction>();

function resolveSchema(fn: ToolFunction, name: string, schema: ToolSchema | null | undefined) {
  // A v4 schema would otherwise fall through to an open schema and accept any arguments (F5).
  if (typeof schema === "object" && schema !== null && "_zod" in schema) {
    throw new TypeError("zod v4 is not supported; import from 'zod/v3' or pass a JSON Schema");
  }
  if (isZod(schema)) return zodToToolSchema(schema, name);
  // Python treats an empty dict as "none given".
  if (isPlainObject(schema) && Object.keys(schema).length > 0) return schema;
  if (!warnedSchemaless.has(fn)) {
    warnedSchemaless.add(fn);
    logger.warning(
      'Tool \'%s\' has no schema, so the model is shown an open {"type": "object"} schema and argument validation constrains nothing. Pass a zod object or a JSON Schema as `schema`.',
      name,
    );
  }
  return { type: "object" };
}

/**
 * Turn a function into a {@link FunctionTool}. The function receives the arguments object
 * (`fn(args)`), not keyword arguments:
 *
 * ```ts
 * const formatCurrency = functionTool(({ amount }) => `${amount} USD`, {
 *   description: "Format a number as a currency string.",
 *   schema: z.object({ amount: z.number() }),
 * });
 * const server = new MCPServerFunction("utils", [formatCurrency]);
 * ```
 */
export function functionTool(fn: ToolFunction, opts: FunctionToolOptions = {}): FunctionTool {
  const name = opts.name || fn.name || "unknown";
  const inputSchema = resolveSchema(fn, name, opts.schema);
  return new FunctionTool({
    name,
    fn: isZod(opts.schema) ? enforceZod(fn, name, opts.schema) : fn,
    description: opts.description ?? "",
    inputSchema,
  });
}

type SafeParse = (v: unknown) => { success: boolean; error?: { issues: ZodIssueLike[] } };
interface ZodIssueLike {
  path: (string | number)[];
  message: string;
}

/**
 * Wrap `fn` so the zod schema's own checks (bounds, formats, refinements) run before the body; the
 * JSON Schema the model sees only carries types. The body still receives the raw arguments.
 */
function enforceZod(fn: ToolFunction, name: string, schema: ZodLike): ToolFunction {
  const safeParse = (schema as { safeParse?: SafeParse }).safeParse;
  if (typeof safeParse !== "function") return fn;
  const shape = (def(schema).shape as () => Record<string, { safeParse?: SafeParse }>)();
  const takesNull = (k: string): boolean => shape[k]?.safeParse?.(null).success === true;
  return (args) => {
    // Providers send null for an unfilled optional; the shape check allows it, so treat it as absent.
    const given = Object.fromEntries(
      Object.entries(args).filter(([k, v]) => v !== null || takesNull(k)),
    );
    const result = safeParse.call(schema, given);
    if (!result.success) {
      const issues = (result.error?.issues ?? [])
        .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
        .join("; ");
      throw new ToolArgumentError(`Tool '${name}' received invalid argument(s): ${issues}`);
    }
    return fn(args);
  };
}

/** The dict tool format: `{name, description, inputSchema, fn}` (only `fn` is required). */
export interface FunctionToolDict {
  fn: ToolFunction;
  name?: string;
  description?: string;
  inputSchema?: ToolSchema;
}

/** Anything {@link MCPServerFunction} accepts as a tool. */
export type FunctionToolLike = FunctionTool | ToolFunction | FunctionToolDict;

/** Python's `type(x).__name__` for the values a caller can pass here. */
function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (Array.isArray(v)) return "list";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  return typeof v === "object"
    ? ((v.constructor as { name?: string })?.name ?? "object")
    : typeof v;
}

function coerceToFunctionTool(item: FunctionToolLike): FunctionTool {
  if (item instanceof FunctionTool) return item;
  if (typeof item === "function") return functionTool(item);
  if (isPlainObject(item)) {
    const fn = (item as Partial<FunctionToolDict>).fn;
    if (typeof fn !== "function") {
      throw pyError(
        "ValueError",
        `Tool dict must contain a callable 'fn' key. Got keys: ${pyRepr(Object.keys(item))}`,
      );
    }
    return functionTool(fn, {
      name: item.name || fn.name || "unknown",
      description: item.description || "",
      schema: item.inputSchema ?? null,
    });
  }
  throw new TypeError(`Expected FunctionTool, callable, or dict — got ${pyTypeName(item)}`);
}

/**
 * Wraps plain functions as an in-process MCPServer. Tool bodies run in the calling process with its
 * full authority, and their arguments come from the model: treat every argument as hostile input.
 * `callTool` validates arguments against the tool's declared schema before dispatch (security
 * finding F5), rejecting wrong types, missing and undeclared arguments as `isError` results the
 * model can correct; that narrows the *shape*, it cannot sanitise the contents.
 *
 * Local tools are outside the trust layer: there is no pinning gate and no trust config.
 */
export class MCPServerFunction extends MCPServer {
  private readonly serverName: string;
  private readonly registry = new Map<string, [MCPTool, ToolFunction]>();

  constructor(
    name: string,
    tools: readonly FunctionToolLike[],
    options: { contextConfig?: ToolContextConfig | null } = {},
  ) {
    super({ contextConfig: options.contextConfig ?? null });
    this.serverName = name;
    for (const item of tools) {
      const ft = coerceToFunctionTool(item);
      if (this.registry.has(ft.name)) {
        throw pyError(
          "ValueError",
          `MCPServerFunction '${name}': duplicate tool name '${ft.name}'`,
        );
      }
      const tool: MCPTool = {
        name: ft.name,
        description: ft.description,
        inputSchema: ft.inputSchema,
      };
      this.registry.set(ft.name, [tool, ft.fn]);
    }
  }

  get name(): string {
    return this.serverName;
  }

  /** No external connection needed. */
  async connect(): Promise<void> {}

  /** No resources to release. */
  async cleanup(): Promise<void> {}

  async listTools(_metadata?: Record<string, unknown> | null): Promise<MCPTool[]> {
    return [...this.registry.values()].map(([tool]) => tool);
  }

  async callTool(toolName: string, args: Record<string, unknown> | null): Promise<CallToolResult> {
    const entry = this.registry.get(toolName);
    if (entry === undefined) {
      throw new MCPError(`Tool '${toolName}' not registered on server '${this.serverName}'`, {
        serverName: this.serverName,
        toolName,
      });
    }
    const [tool, fn] = entry;
    const a = args || {};
    try {
      // Inside the try: a wrong argument is something the model can correct next turn.
      validateArgumentsAgainstSchema(tool.inputSchema, a, { toolName });
      const result = await fn(a);
      const text = typeof result === "string" ? result : pyJsonDumps(result);
      return { content: [{ type: "text", text }], isError: false };
    } catch (e) {
      const text = pyJsonDumps({
        error: pyStr(e),
        error_type: e instanceof Error ? e.name : "Error",
      });
      return { content: [{ type: "text", text }], isError: true };
    }
  }

  async listPrompts(): Promise<ListPromptsResult> {
    return { prompts: [] };
  }

  async getPrompt(_name: string, _args?: Record<string, unknown> | null): Promise<GetPromptResult> {
    throw new MCPError(`Server '${this.serverName}' has no prompts`, {
      serverName: this.serverName,
    });
  }

  async listResources(): Promise<Resource[]> {
    return [];
  }

  async readResource(_uri: string): Promise<string> {
    return "";
  }
}
