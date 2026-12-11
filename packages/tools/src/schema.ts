// Port of continuum/tools/schema.py: LLM-compatible schema normalisation and argument validation (F5).
import { compareCodePoints, getLogger, isPlainObject, pyRepr } from "@shyftlabs/continuum-core";
import { ToolArgumentError } from "./exceptions.js";

const logger = getLogger("continuum.tools.schema");

type Schema = Record<string, unknown>;

/** JSON Schema keywords that contain nested schemas (processed in this order). */
export const SCHEMA_KEYWORDS_WITH_SUBSCHEMAS: readonly string[] = [
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
];

/**
 * Default schema for arrays without items. An empty `{}` is rejected by LLM providers as "missing
 * items"; anyOf over every type keeps the "any value" meaning.
 */
export const DEFAULT_ARRAY_ITEMS: Readonly<Schema> = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "integer" },
    { type: "boolean" },
    { type: "object" },
    { type: "array", items: { type: "string" } }, // nested array needs items
    { type: "null" },
  ],
};

/** Default type when type is missing. */
export const DEFAULT_TYPE = "object";

/**
 * Normalize an MCP tool schema for LLM provider compatibility: arrays get `items`, objects get
 * `properties`, a missing `type` is inferred, subschemas are normalised recursively, and `strict`
 * adds `required` (all properties) and `additionalProperties: false`. Returns a new schema; a
 * non-object is returned unchanged.
 */
export function normalizeSchemaForLlm<T>(schema: T, strict = false): T {
  if (!isPlainObject(schema)) return schema;
  return normalizeNode(structuredClone(schema), strict, "root") as T;
}

/** {@link normalizeSchemaForLlm} with strict mode enabled. */
export function ensureStrictJsonSchema<T>(schema: T): T {
  return normalizeSchemaForLlm(schema, true);
}

function normalizeNode(schema: Schema, strict: boolean, path: string): Schema {
  let type = schema.type;
  if (type === undefined || type === null) {
    type = inferType(schema);
    if (type) {
      schema.type = type;
      logger.debug("Inferred type '%s' at %s", type, path);
    }
  }

  if (type === "array") normalizeArray(schema, strict, path);
  else if (type === "object") normalizeObject(schema, strict, path);

  for (const keyword of SCHEMA_KEYWORDS_WITH_SUBSCHEMAS) {
    if (!Object.hasOwn(schema, keyword)) continue;
    const value = schema[keyword];
    if (Array.isArray(value)) {
      schema[keyword] = value.map((sub, i) =>
        isPlainObject(sub) ? normalizeNode(sub, strict, `${path}.${keyword}[${i}]`) : sub,
      );
    } else if (isPlainObject(value)) {
      schema[keyword] = normalizeNode(value, strict, `${path}.${keyword}`);
    }
  }
  return schema;
}

function normalizeArray(schema: Schema, strict: boolean, path: string): void {
  if (!Object.hasOwn(schema, "items")) {
    schema.items = structuredClone(DEFAULT_ARRAY_ITEMS);
    logger.debug("Added missing 'items' to array at %s", path);
  } else if (isPlainObject(schema.items) && Object.keys(schema.items).length === 0) {
    schema.items = structuredClone(DEFAULT_ARRAY_ITEMS);
    logger.debug("Replaced empty 'items' schema with default at %s", path);
  }

  const items = schema.items;
  if (isPlainObject(items)) schema.items = normalizeNode(items, strict, `${path}.items`);
  // Tuple validation (items as array).
  if (Array.isArray(items)) {
    schema.items = items.map((item, i) =>
      isPlainObject(item) ? normalizeNode(item, strict, `${path}.items[${i}]`) : item,
    );
  }
  if (isPlainObject(schema.additionalItems)) {
    schema.additionalItems = normalizeNode(
      schema.additionalItems,
      strict,
      `${path}.additionalItems`,
    );
  }
  if (isPlainObject(schema.contains)) {
    schema.contains = normalizeNode(schema.contains, strict, `${path}.contains`);
  }
}

function normalizeObject(schema: Schema, strict: boolean, path: string): void {
  if (!Object.hasOwn(schema, "properties")) {
    schema.properties = {};
    logger.debug("Added missing 'properties' to object at %s", path);
  }

  const properties = schema.properties;
  if (isPlainObject(properties)) {
    for (const [name, prop] of Object.entries(properties)) {
      if (isPlainObject(prop)) {
        properties[name] = normalizeNode(prop, strict, `${path}.properties.${name}`);
      }
    }
  }
  if (isPlainObject(schema.additionalProperties)) {
    schema.additionalProperties = normalizeNode(
      schema.additionalProperties,
      strict,
      `${path}.additionalProperties`,
    );
  }
  const patterns = schema.patternProperties;
  if (isPlainObject(patterns)) {
    for (const [pattern, sub] of Object.entries(patterns)) {
      if (isPlainObject(sub)) {
        patterns[pattern] = normalizeNode(sub, strict, `${path}.patternProperties.${pattern}`);
      }
    }
  }

  if (strict) {
    const props = schema.properties;
    if (!Object.hasOwn(schema, "required") && pyTruthy(props)) {
      if (!isPlainObject(props)) {
        // Python calls .keys() on it
        throw Object.assign(new Error(`'${pyTypeName(props)}' object has no attribute 'keys'`), {
          name: "AttributeError",
        });
      }
      schema.required = Object.keys(props);
      logger.debug("Added 'required' with all properties at %s", path);
    }
    if (!Object.hasOwn(schema, "additionalProperties")) {
      schema.additionalProperties = false;
      logger.debug("Set 'additionalProperties: false' at %s", path);
    }
  }
}

/** Python truthiness of a decoded JSON value. */
function pyTruthy(v: unknown): boolean {
  if (Array.isArray(v) || typeof v === "string") return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

function inferType(schema: Schema): string | null {
  const has = (keys: readonly string[]): boolean => keys.some((k) => Object.hasOwn(schema, k));
  if (has(["properties", "additionalProperties", "patternProperties"])) return "object";
  if (has(["items", "additionalItems", "contains"])) return "array";
  // enum or a composite keyword: could be any type, so do not infer.
  if (has(["enum"]) || has(SCHEMA_KEYWORDS_WITH_SUBSCHEMAS)) return null;
  // Keys but no type ({"description": ...}) default to object.
  if (Object.keys(schema).length > 0 && !Object.hasOwn(schema, "type")) return DEFAULT_TYPE;
  return null;
}

// =============================================================================
// Argument validation (security finding F5)
// =============================================================================

// JSON Schema type name -> predicate over a decoded JSON value. JS numbers cannot tell `3.0` from
// `3`, so `3.0` passes "integer" here while Python rejects it (accepted divergence).
const TYPE_PREDICATES: Record<string, (v: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  integer: (v) => Number.isInteger(v),
  number: (v) => typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => isPlainObject(v),
  null: (v) => v === null,
};

/** Python `type(v).__name__` for a decoded JSON value. */
export function pyTypeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (Array.isArray(v)) return "list";
  if (isPlainObject(v)) return "dict";
  return (v as object).constructor?.name ?? typeof v;
}

/** Python `==` on decoded JSON, where `True == 1 == 1.0` and dicts ignore key order. */
export function pyEq(a: unknown, b: unknown): boolean {
  const num = (v: unknown): unknown => (typeof v === "boolean" ? Number(v) : v);
  if (num(a) === num(b)) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => pyEq(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && pyEq(a[k], b[k]))
    );
  }
  return false;
}

/** Whether `value` satisfies a schema's `type` (a name or a list); unknown names pass. */
function typeMatches(declared: unknown, value: unknown): boolean {
  const names = Array.isArray(declared) ? declared : [declared];
  const checked = names.filter((n) => typeof n === "string" && Object.hasOwn(TYPE_PREDICATES, n));
  return (
    checked.length === 0 ||
    checked.some((n) => (TYPE_PREDICATES[n] as (v: unknown) => boolean)(value))
  );
}

const sorted = (names: Iterable<string>): string[] => [...names].sort(compareCodePoints);

/**
 * Check `args` against a tool's declared `inputSchema`; throws {@link ToolArgumentError} naming the
 * offending parameter. Enforced: required keys, unknown keys (when `properties` is listed and
 * `additionalProperties` is not `true`), top-level `type` and `enum` per property. Not enforced:
 * nested structure, anything under an empty `{}` property. A validly typed argument is still
 * attacker text: tool bodies must treat their arguments as hostile input.
 */
export function validateArgumentsAgainstSchema(
  schema: unknown,
  args: unknown,
  options: { toolName: string },
): void {
  const { toolName } = options;
  if (!isPlainObject(schema)) return;

  if (!isPlainObject(args)) {
    throw new ToolArgumentError(
      `Tool '${toolName}' expects an object of arguments, got ${pyTypeName(args)}`,
    );
  }

  const properties = schema.properties;
  // A list of names; a string also works in Python (iterated by character, `in` by substring).
  const required = (schema.required || []) as string[] | string;

  const missing = [...required].filter((name) => !Object.hasOwn(args, name));
  if (missing.length > 0) {
    throw new ToolArgumentError(
      `Tool '${toolName}' is missing required argument(s): ${sorted(missing).join(", ")}`,
    );
  }

  if (isPlainObject(properties) && schema.additionalProperties !== true) {
    const unknown = Object.keys(args).filter((name) => !Object.hasOwn(properties, name));
    if (unknown.length > 0) {
      throw new ToolArgumentError(
        `Tool '${toolName}' received unknown argument(s): ${sorted(unknown).join(", ")}. ` +
          `Accepted: ${sorted(Object.keys(properties)).join(", ") || "(none)"}`,
      );
    }
  }

  if (!isPlainObject(properties)) return;

  for (const [name, value] of Object.entries(args)) {
    const prop = Object.hasOwn(properties, name) ? properties[name] : undefined;
    if (!isPlainObject(prop) || Object.keys(prop).length === 0) continue; // open schema

    // Providers send an explicit null for an unfilled optional; the default handles it.
    if (value === null && !required.includes(name)) continue;

    const declared = prop.type;
    if (declared !== undefined && declared !== null && !typeMatches(declared, value)) {
      const expected = typeof declared === "string" ? declared : (declared as string[]).join("/");
      throw new ToolArgumentError(
        `Tool '${toolName}' argument '${name}' must be ${expected}, got ${pyTypeName(value)}`,
      );
    }

    const choices = prop.enum;
    if (Array.isArray(choices) && !choices.some((c) => pyEq(value, c))) {
      throw new ToolArgumentError(
        `Tool '${toolName}' argument '${name}' must be one of ` +
          `${choices.map((c) => pyRepr(c)).join(", ")}, got ${pyRepr(value)}`,
      );
    }
  }
}
