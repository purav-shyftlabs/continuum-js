// The JSON Schema pydantic 2 `model_json_schema()` emits, built from a zod object, so the
// response_format TS sends equals Python's (conformance llm/response-format). The zod <-> pydantic
// mapping is the one schemaPrompt uses (spec 03 section 4.4): `.optional()` is `T | None = None`,
// `.nullable()` is `T | None`, `.default(v)` a default, `z.enum` / `z.literal` a Literal, `z.record`
// a dict, a named schema (defineOutputSchema) a nested model under `$defs`.
// Not pydantic: an unnamed nested z.object is inlined without a title, and zod types with no pydantic
// twin (tuples, intersections, effects other than refine, ...) fall back to zod-to-json-schema.
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

type Json = Record<string, unknown>;

/** Python `name.title()` with `_` as a space: pydantic's default field title. */
function pyTitle(name: string): string {
  let out = "";
  let prevCased = false;
  for (const ch of name) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    const cased = lower !== upper;
    out += cased ? (prevCased ? lower : upper) : ch;
    prevCased = cased;
  }
  return out.replaceAll("_", " ");
}

/** pydantic's key order: sorted at every level, except property order and default values. */
function sortKeys(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map((v) => sortKeys(v, parentKey));
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value);
  if (parentKey !== "properties") keys.sort();
  const out: Json = {};
  for (const k of keys) {
    const v = (value as Json)[k];
    out[k] = k === "default" ? v : sortKeys(v, k);
  }
  return out;
}

const kind = (t: z.ZodTypeAny): string => t._def.typeName as string;

/**
 * pydantic's `model_json_schema()` for a zod object (keys sorted as pydantic sorts them).
 * `modelOf` gives the model (name and registered schema) of a zod object registered with
 * defineOutputSchema; a nested one renders under `$defs` with the registered schema's description.
 */
export function pydanticJsonSchema(
  root: z.AnyZodObject,
  title: string,
  modelOf: (obj: z.AnyZodObject) => { name: string; schema: z.AnyZodObject } | undefined,
): Json {
  const defs = new Map<string, Json>();

  const objectSchema = (obj: z.AnyZodObject, objTitle?: string, doc?: string): Json => {
    const properties: Json = {};
    const required: string[] = [];
    for (const [name, field] of Object.entries(obj.shape as Record<string, z.ZodTypeAny>)) {
      const [schema, isRequired] = fieldSchema(name, field);
      properties[name] = schema;
      if (isRequired) required.push(name);
    }
    const s: Json = { properties, type: "object" };
    if (required.length > 0) s.required = required;
    if (objTitle !== undefined) s.title = objTitle;
    if (doc !== undefined) s.description = doc;
    const unknownKeys = obj._def.unknownKeys as string;
    if (unknownKeys === "strict")
      s.additionalProperties = false; // extra="forbid"
    else if (unknownKeys === "passthrough") s.additionalProperties = true; // extra="allow"
    return s;
  };

  /** `T | None`: the base's branches plus null (a union flattens, as `int | str | None` does). */
  const withNull = (base: z.ZodTypeAny): Json => {
    const branches = kind(base) === "ZodUnion" ? (base._def.options as z.ZodTypeAny[]) : [base];
    return { anyOf: [...branches.map(typeSchema), { type: "null" }] };
  };

  /** A non-field position (list item, dict value, union branch): wrappers only add null. */
  const typeSchema = (t: z.ZodTypeAny): Json => {
    switch (kind(t)) {
      case "ZodOptional":
      case "ZodNullable":
        return withNull(t._def.innerType);
      case "ZodDefault":
        return typeSchema(t._def.innerType);
      case "ZodEffects":
        return typeSchema(t._def.schema);
      case "ZodString":
        return stringSchema(t);
      case "ZodNumber":
        return numberSchema(t);
      case "ZodBoolean":
        return { type: "boolean" };
      case "ZodNull":
        return { type: "null" };
      case "ZodAny":
      case "ZodUnknown":
        return {};
      case "ZodArray": {
        const s: Json = { items: typeSchema(t._def.type), type: "array" };
        if (t._def.minLength) s.minItems = t._def.minLength.value;
        if (t._def.maxLength) s.maxItems = t._def.maxLength.value;
        return s;
      }
      case "ZodRecord": {
        const value = t._def.valueType as z.ZodTypeAny;
        const open = ["ZodAny", "ZodUnknown"].includes(kind(value));
        return { additionalProperties: open ? true : typeSchema(value), type: "object" };
      }
      case "ZodEnum":
        return literalSchema(t._def.values as unknown[]);
      case "ZodLiteral":
        return literalSchema([t._def.value]);
      case "ZodUnion":
        return { anyOf: (t._def.options as z.ZodTypeAny[]).map(typeSchema) };
      case "ZodObject": {
        const model = modelOf(t as z.AnyZodObject);
        if (model === undefined) return objectSchema(t as z.AnyZodObject);
        const { name, schema } = model;
        if (!defs.has(name)) {
          defs.set(name, {}); // reserve the name first, so a self-reference stops here
          defs.set(name, objectSchema(t as z.AnyZodObject, name, schema.description));
        }
        return { $ref: `#/$defs/${name}` };
      }
      default: {
        // shortcut: no pydantic twin, so zod-to-json-schema's rendering; extend the cases above if one matters.
        const { $schema: _, ...json } = zodToJsonSchema(t, {
          target: "jsonSchema7",
          $refStrategy: "none",
        }) as Json;
        return json;
      }
    }
  };

  /** A model field: title, description and default around the type (`T | None` as anyOf). */
  const fieldSchema = (name: string, field: z.ZodTypeAny): [Json, boolean] => {
    let t = field;
    let required = true;
    let nullable = false;
    let description: string | undefined;
    let defaultValue: { value: unknown } | undefined;
    for (;;) {
      description ??= t.description;
      const k = kind(t);
      if (k === "ZodOptional") {
        required = false;
        nullable = true;
        defaultValue ??= { value: null };
      } else if (k === "ZodNullable") nullable = true;
      else if (k === "ZodDefault") {
        required = false;
        defaultValue ??= { value: t._def.defaultValue() };
      } else break;
      t = t._def.innerType;
    }
    const core = nullable ? withNull(t) : typeSchema(t);
    const s: Json = { ...core };
    // pydantic gives a model-typed field (or its `| None`) no title of its own.
    const isModel = kind(t) === "ZodObject" && modelOf(t as z.AnyZodObject) !== undefined;
    if (!isModel) s.title = pyTitle(name);
    if (description !== undefined) s.description = description;
    if (defaultValue) s.default = defaultValue.value;
    return [s, required];
  };

  const out = objectSchema(root, title, root.description);
  if (defs.size > 0) out.$defs = Object.fromEntries(defs);
  return sortKeys(out) as Json;
}

function stringSchema(t: z.ZodTypeAny): Json {
  const s: Json = { type: "string" };
  for (const c of t._def.checks as { kind: string; value?: unknown; regex?: RegExp }[]) {
    if (c.kind === "min") s.minLength = c.value;
    else if (c.kind === "max") s.maxLength = c.value;
    else if (c.kind === "regex" && c.regex) s.pattern = c.regex.source;
    else if (c.kind === "email") s.format = "email";
    else if (c.kind === "url") s.format = "uri";
    else if (c.kind === "uuid") s.format = "uuid";
    else if (c.kind === "datetime") s.format = "date-time";
  }
  return s;
}

function numberSchema(t: z.ZodTypeAny): Json {
  const checks = t._def.checks as { kind: string; value?: number; inclusive?: boolean }[];
  const s: Json = { type: checks.some((c) => c.kind === "int") ? "integer" : "number" };
  for (const c of checks) {
    if (c.kind === "min") s[c.inclusive ? "minimum" : "exclusiveMinimum"] = c.value;
    else if (c.kind === "max") s[c.inclusive ? "maximum" : "exclusiveMaximum"] = c.value;
    else if (c.kind === "multipleOf") s.multipleOf = c.value;
  }
  return s;
}

/** `Literal[...]`: one value is `const`, several `enum`; a shared JSON type adds `type`. */
function literalSchema(raw: unknown[]): Json {
  const values = [...new Set(raw)]; // typing.Literal drops repeats
  const types = new Set(values.map((v) => jsonType(v)));
  const s: Json = values.length === 1 ? { const: values[0] } : { enum: values };
  const only = types.size === 1 ? [...types][0] : undefined;
  if (only) s.type = only;
  return s;
}

function jsonType(v: unknown): string | undefined {
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  if (v === null) return "null";
  return undefined;
}
