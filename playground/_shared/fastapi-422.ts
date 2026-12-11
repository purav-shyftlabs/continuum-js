// FastAPI's request-validation body (`{"detail": [{type, loc, msg, input}]}`) built from zod issues,
// for the field types the playground request models use: str and bool.
// shortcut: pydantic's lax coercions (bool from 0/1 or "true"/"yes", ...) are not mirrored, zod
// rejects those inputs; add z.preprocess per field if a client relies on them.
import type { ZodIssue } from "zod";

/** One FastAPI/pydantic validation error item. */
export interface FastApiErrorItem {
  type: string;
  loc: (string | number)[];
  msg: string;
  input: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Map zod issues for `input` (the parsed body or query record) to FastAPI's `detail` list. */
export function fastapiDetail(
  issues: readonly ZodIssue[],
  target: string,
  input: unknown,
): FastApiErrorItem[] {
  const where = target === "json" ? "body" : target;
  return issues.map((i): FastApiErrorItem => {
    const loc = [where, ...i.path];
    if (i.path.length === 0) {
      return input == null
        ? { type: "missing", loc, msg: "Field required", input: null }
        : {
            type: "model_attributes_type",
            loc,
            msg: "Input should be a valid dictionary or object to extract fields from",
            input,
          };
    }
    const key = String(i.path[0]);
    if (isObject(input) && !(key in input)) {
      // pydantic reports the whole body as the input of a missing body field; query has none.
      return {
        type: "missing",
        loc,
        msg: "Field required",
        input: where === "body" ? input : null,
      };
    }
    const value = isObject(input) ? input[key] : undefined;
    if (i.code === "invalid_type" && i.expected === "string") {
      return { type: "string_type", loc, msg: "Input should be a valid string", input: value };
    }
    if (i.code === "invalid_type" && i.expected === "boolean") {
      return typeof value === "string" || typeof value === "number"
        ? {
            type: "bool_parsing",
            loc,
            msg: "Input should be a valid boolean, unable to interpret input",
            input: value,
          }
        : { type: "bool_type", loc, msg: "Input should be a valid boolean", input: value };
    }
    return { type: i.code, loc, msg: i.message, input: value };
  });
}
