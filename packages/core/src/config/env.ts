// pydantic-settings env parsing as zod schemas over the raw env string (spec 03 section 4.11).
// The accepted forms are pinned by conformance/fixtures/settings/env-parse.json (real pydantic output).
import { z } from "zod";

/** A Settings field's Python annotation, as the settings fixture spells it. */
export type FieldKind =
  | "str"
  | "str | None"
  | "int"
  | "int | None"
  | "float"
  | "bool"
  | "bool | None"
  | "Literal";

const TRUE = new Set(["1", "true", "t", "yes", "y", "on"]);
const FALSE = new Set(["0", "false", "f", "no", "n", "off"]);
const D = "[0-9](?:_?[0-9])*";
// pydantic int: surrounding whitespace, a sign, underscores and a zero fraction ("5.0") are accepted.
const INT = new RegExp(`^[+-]?${D}(?:\\.0*)?$`);
// Python float(): underscores between digits, exponent, inf/infinity/nan.
const FLOAT = new RegExp(
  `^[+-]?(?:(?:${D}(?:\\.(?:${D})?)?|\\.${D})(?:[eE][+-]?${D})?|inf(?:inity)?|nan)$`,
  "i",
);

/** Parses a pydantic bool from an env string, or returns undefined when pydantic rejects it. */
export function parseEnvBool(raw: string): boolean | undefined {
  const s = raw.toLowerCase();
  return TRUE.has(s) ? true : FALSE.has(s) ? false : undefined;
}

/** Parses a pydantic int from an env string, or returns undefined when pydantic rejects it. */
export function parseEnvInt(raw: string): number | undefined {
  const s = raw.trim();
  return INT.test(s) ? Number.parseInt(s.replaceAll("_", ""), 10) : undefined;
}

/** Parses a pydantic float from an env string, or returns undefined when pydantic rejects it. */
export function parseEnvFloat(raw: string): number | undefined {
  const s = raw.trim();
  if (!FLOAT.test(s)) return undefined;
  const t = s
    .replaceAll("_", "")
    .toLowerCase()
    .replace(/^([+-]?)inf(inity)?$/, "$1Infinity");
  return t.endsWith("nan") ? Number.NaN : Number(t);
}

function parsed<T>(
  parse: (raw: string) => T | undefined,
  what: string,
): z.ZodType<T, z.ZodTypeDef, string> {
  return z.string().transform((raw, ctx) => {
    const v = parse(raw);
    if (v === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Input should be a valid ${what}` });
      return z.NEVER;
    }
    return v;
  });
}

/** The zod schema that turns one raw env string into the field's value. */
export function envSchema(
  kind: FieldKind,
  choices?: readonly string[],
): z.ZodType<unknown, z.ZodTypeDef, string> {
  switch (kind) {
    case "bool":
    case "bool | None":
      return parsed(parseEnvBool, "boolean");
    case "int":
    case "int | None":
      return parsed(parseEnvInt, "integer");
    case "float":
      return parsed(parseEnvFloat, "number");
    case "Literal":
      return z.enum(choices as [string, ...string[]]);
    default:
      return z.string(); // str and str | None keep the raw value, "" included
  }
}
