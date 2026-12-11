// llm conformance: the cases in fixtures/llm against @shyftlabs/continuum-llm's wire types and structured output.
import {
  ChatMessage,
  defineOutputSchema,
  schemaPrompt,
  toOpenaiResponseFormat,
} from "@shyftlabs/continuum-llm";
import { z } from "zod";
import { defineArea } from "./cases.js";

interface FieldSpec {
  name: string;
  type: string;
  kind: "required" | "default" | "optional_none" | "nullable_required";
  description: string | null;
  literal: string[];
  bounds?: [number, number, number, number, number];
}

/** The zod twin of the generator's Pydantic model (the spec 03 section 4.4 mapping). */
function buildSchema(spec: {
  name: string;
  nested: string;
  forbid?: boolean;
  fields: FieldSpec[];
}) {
  const inner = defineOutputSchema(spec.nested, z.object({ value: z.number().int() })).schema;
  const base = (f: FieldSpec): [z.ZodTypeAny, unknown] => {
    const [lo, hi, ge, le, lt] = f.bounds ?? [0, 0, 0, 0, 0];
    switch (f.type) {
      // response-format's extra types (generate_llm.py EXTRA).
      case "str_c":
        return [
          z
            .string()
            .min(lo)
            .max(hi)
            .regex(/^[a-z]/),
          null,
        ];
      case "int_c":
        return [z.number().int().gte(ge).lte(le), null];
      case "float_c":
        return [z.number().gt(0).lt(lt).multipleOf(0.5), null];
      case "list_str":
        return [z.array(z.string()).min(lo).max(hi), null];
      case "list_int":
        return [z.array(z.number().int()), null];
      case "dict_int":
        return [z.record(z.number().int()), null];
      case "union":
        return [z.union([z.number().int(), z.string()]), null];
      case "list_nested":
        return [z.array(inner), null];
      case "str":
        return [z.string(), "x"];
      case "int":
        return [z.number().int(), 1];
      case "float":
        return [z.number(), 0.5];
      case "bool":
        return [z.boolean(), false];
      case "list":
        return [z.array(z.unknown()), []];
      case "dict":
        return [z.record(z.unknown()), {}];
      case "Literal":
        return [z.enum(f.literal as [string, ...string[]]), f.literal[0]];
      case "nested":
        return [inner, null];
      default:
        return [z.any(), null];
    }
  };
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const f of spec.fields) {
    let [t, def] = base(f);
    if (f.kind === "nullable_required") t = t.nullable();
    else if (f.kind === "optional_none") t = t.nullable().optional();
    else if (f.kind === "default") t = t.default(def);
    shape[f.name] = f.description === null ? t : t.describe(f.description);
  }
  const obj = z.object(shape);
  return defineOutputSchema(spec.name, spec.forbid ? obj.strict() : obj);
}

defineArea("llm", {
  "chat-message-to-dict": (i) => ChatMessage.toDict(ChatMessage.parse(i)),
  "schema-prompt": (i) => schemaPrompt(buildSchema(i)),
  "response-format": (i) => toOpenaiResponseFormat(buildSchema(i)),
});
