// llm conformance: the cases in fixtures/llm against @continuum/llm's wire types and structured output.
import { ChatMessage, defineOutputSchema, schemaPrompt } from "@continuum/llm";
import { z } from "zod";
import { defineArea } from "./cases.js";

interface FieldSpec {
  name: string;
  type: string;
  kind: "required" | "default" | "optional_none" | "nullable_required";
  description: string | null;
  literal: string[];
}

/** The zod twin of the generator's Pydantic model (the spec 03 section 4.4 mapping). */
function buildSchema(spec: { name: string; nested: string; fields: FieldSpec[] }) {
  const base = (f: FieldSpec): [z.ZodTypeAny, unknown] => {
    switch (f.type) {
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
        return [
          defineOutputSchema(spec.nested, z.object({ value: z.number().int() })).schema,
          null,
        ];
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
  return defineOutputSchema(spec.name, z.object(shape));
}

defineArea("llm", {
  "chat-message-to-dict": (i) => ChatMessage.toDict(ChatMessage.parse(i)),
  "schema-prompt": (i) => schemaPrompt(buildSchema(i)),
});
