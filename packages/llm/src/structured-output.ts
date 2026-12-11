// Port of continuum/llm/structured_output.py: the single owner of "schema in, validated object out",
// shared by the non-streaming executor and the streaming runner.
//
//   schemaPrompt(schema)              a system instruction listing the exact JSON shape (works on
//                                     every provider);
//   toOpenaiResponseFormat(schema)    an OpenAI json_schema response_format;
//   coerceAndValidate(text, schema)   parse model output into a validated value, tolerating
//                                     markdown fences, prose and a single-key wrapper.
//
// A Pydantic model class becomes an OutputSchema: a zod object plus the name Python took from
// `__name__` (spec 03 section 4.4).
import { isPlainObject, PY_WHITESPACE_CLASS, pyStrip } from "@shyftlabs/continuum-core";
import type { z } from "zod";
import { pydanticJsonSchema } from "./pydantic-schema.js";
import type { LLMResponse } from "./types.js";

/** The synthetic tool that forces a schema on providers without response_format. */
export const STRUCTURED_OUTPUT_TOOL = "emit_structured_output";
export const STRUCTURED_OUTPUT_TOOL_DESCRIPTION =
  "Return the final answer. Call this exactly once, with arguments matching the schema.";

const BRAND: unique symbol = Symbol.for("continuum.OutputSchema");
/**
 * Registered output schemas, so a nested one renders by its name. Keyed by the object's shape
 * getter, which `.describe()` and the other cloning methods carry over to the copy.
 */
const names = new WeakMap<object, { name: string; schema: z.AnyZodObject }>();

/** A named zod object schema (Python: a Pydantic model class). */
export interface OutputSchema<T extends z.AnyZodObject = z.AnyZodObject> {
  readonly name: string;
  readonly schema: T;
  readonly [BRAND]: true;
}

/** Name a zod object schema for structured output (`name` replaces the model's `__name__`). */
export function defineOutputSchema<T extends z.AnyZodObject>(
  name: string,
  schema: T,
): OutputSchema<T> {
  names.set(schema._def.shape, { name, schema });
  return Object.freeze({ name, schema, [BRAND]: true as const });
}

/** True only for an {@link OutputSchema} (Python `is_pydantic_schema`). */
export function isOutputSchema(schema: unknown): schema is OutputSchema {
  return (
    typeof schema === "object" &&
    schema !== null &&
    (schema as { [BRAND]?: unknown })[BRAND] === true
  );
}

/** Unwrap optional / nullable / default layers: the base type, `| None`, and whether it is required. */
function unwrap(type: z.ZodTypeAny): { base: z.ZodTypeAny; nullable: boolean; required: boolean } {
  let t = type;
  let nullable = false;
  let required = true;
  for (;;) {
    const kind = t._def.typeName as string;
    if (kind === "ZodOptional") {
      nullable = true; // `x: T | None = None`
      required = false;
    } else if (kind === "ZodNullable") nullable = true;
    else if (kind === "ZodDefault") required = false;
    else return { base: t, nullable, required };
    t = t._def.innerType;
  }
}

/** A zod type as Python renders its annotation (`__name__`, else `str(annotation)`). */
function pyTypeName(type: z.ZodTypeAny): string {
  const { base, nullable } = unwrap(type);
  const name = baseTypeName(base);
  return nullable ? `${name} | None` : name;
}

function baseTypeName(t: z.ZodTypeAny): string {
  switch (t._def.typeName as string) {
    case "ZodString":
      return "str";
    case "ZodNumber":
      return (t._def.checks as { kind: string }[]).some((c) => c.kind === "int") ? "int" : "float";
    case "ZodBoolean":
      return "bool";
    case "ZodArray":
      return "list";
    case "ZodRecord":
      return "dict";
    case "ZodObject":
      return names.get(t._def.shape)?.name ?? "dict";
    case "ZodEnum":
    case "ZodLiteral":
      return "Literal";
    case "ZodUnion":
      return (t._def.options as z.ZodTypeAny[]).map(pyTypeName).join(" | ");
    default:
      return "Any";
  }
}

/** A system instruction telling the model the exact JSON shape to emit. */
export function schemaPrompt(schema: OutputSchema): string {
  const shape = schema.schema.shape as Record<string, z.ZodTypeAny>;
  const fields = Object.entries(shape).map(([name, field]) => {
    // Pydantic: a field with a default is optional (zod .default(), or .optional() for `= None`).
    const required = unwrap(field).required ? "required" : "optional";
    const desc = field.description ? ` — ${field.description}` : "";
    return `  "${name}": ${pyTypeName(field)}  (${required})${desc}`;
  });
  return (
    "You MUST respond with ONLY a single JSON object that exactly matches this " +
    "schema — no markdown fences, no prose, no extra keys:\n" +
    `${fields.join("\n")}\n` +
    `Use exactly these field names: ${Object.keys(shape).join(", ")}.`
  );
}

/**
 * The JSON Schema of an output schema, as pydantic's `model_json_schema()` renders the equivalent
 * model (titles, `$defs` for named nested schemas, pydantic's key order).
 */
export function outputJsonSchema(schema: OutputSchema): Record<string, unknown> {
  return pydanticJsonSchema(schema.schema, schema.name, (obj) => names.get(obj._def.shape));
}

/** An OpenAI `json_schema` response_format (not `strict`). */
export function toOpenaiResponseFormat(schema: OutputSchema): Record<string, unknown> {
  return {
    type: "json_schema",
    json_schema: { name: schema.name, schema: outputJsonSchema(schema) },
  };
}

/** The OpenAI-wire `tools`/`tool_choice` pair that forces `schema` through the synthetic tool. */
export function openaiSchemaTool(schema: Record<string, unknown>): Record<string, unknown> {
  return {
    tools: [
      {
        type: "function",
        function: {
          name: STRUCTURED_OUTPUT_TOOL,
          description: STRUCTURED_OUTPUT_TOOL_DESCRIPTION,
          parameters: schema,
        },
      },
    ],
    tool_choice: { type: "function", function: { name: STRUCTURED_OUTPUT_TOOL } },
  };
}

/** True if this built request forced the synthetic schema tool (Anthropic or OpenAI spelling). */
export function forcesStructuredTool(kwargs: Record<string, unknown>): boolean {
  const choice = kwargs.tool_choice;
  if (!isPlainObject(choice)) return false;
  const fn = choice.function;
  const name = choice.name || (isPlainObject(fn) ? fn.name : null);
  return name === STRUCTURED_OUTPUT_TOOL;
}

/** Present a forced schema answer (the synthetic tool's arguments) as ordinary content. */
export function unwrapStructuredToolCall(response: LLMResponse): LLMResponse {
  for (const call of response.tool_calls ?? []) {
    if (call.function.name === STRUCTURED_OUTPUT_TOOL) {
      return {
        ...response,
        content: call.function.arguments,
        tool_calls: null,
        finish_reason: "stop",
      };
    }
  }
  return response;
}

/** The bare JSON Schema of a `json_schema` response_format, else null. */
export function schemaFromResponseFormat(responseFormat: unknown): Record<string, unknown> | null {
  if (!isPlainObject(responseFormat) || responseFormat.type !== "json_schema") return null;
  const block = responseFormat.json_schema;
  if (!isPlainObject(block)) return null;
  return isPlainObject(block.schema) ? block.schema : null;
}

/** True if `content` parses as JSON once fences and prose are stripped. */
export function looksLikeJson(content: string | null | undefined): boolean {
  if (!content) return false;
  try {
    JSON.parse(stripToJson(content));
    return true;
  } catch {
    return false;
  }
}

const RSTRIP_WS = new RegExp(`[${PY_WHITESPACE_CLASS}]+$`);

/** Strip markdown fences and, if needed, extract an embedded JSON object/array. */
function stripToJson(content: string): string {
  let s = pyStrip(content);
  if (s.startsWith("```")) {
    s = s.replace(/^```[a-z]*\n?/, "");
    s = s.replace(/`+$/, "").replace(RSTRIP_WS, "");
  }
  const jsonLike = (s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"));
  if (!jsonLike) {
    const match = /\{[\s\S]*\}|\[[\s\S]*\]/.exec(s);
    if (match) s = match[0];
  }
  return s;
}

/** Unwrap `{"SchemaName": {...}}` if the model wrapped the payload by name. */
function unwrapSchemaKey(parsed: unknown, schema: OutputSchema): unknown {
  if (isPlainObject(parsed)) {
    const keys = Object.keys(parsed);
    if (keys.length === 1 && keys[0] === schema.name) {
      const inner = parsed[schema.name];
      return Array.isArray(inner) ? { leads: inner } : inner; // legacy, preserved from Python
    }
  }
  return parsed;
}

/**
 * Parse `content` into a validated value of `schema`: `[value, null]` on success, `[null, error]`
 * on invalid JSON or a schema mismatch. Never throws.
 */
export function coerceAndValidate<T extends z.AnyZodObject>(
  content: string | null | undefined,
  schema: OutputSchema<T>,
): [z.infer<T>, null] | [null, string] {
  if (!content) return [null, "empty content"];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripToJson(content));
  } catch (e) {
    return [null, `response is not valid JSON: ${(e as Error).message}`];
  }
  const result = schema.schema.safeParse(unwrapSchemaKey(parsed, schema));
  if (result.success) return [result.data, null];
  return [null, `response did not match schema ${schema.name}: ${result.error.message}`];
}
