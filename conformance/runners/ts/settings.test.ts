// settings conformance: the cases in fixtures/settings against @shyftlabs/continuum-core's Settings.
import { getLogger, resolveMilvusUri, SETTINGS_FIELDS, Settings } from "@shyftlabs/continuum-core";
import { defineArea } from "./cases.js";

const camel = (s: string): string => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
const load = (vars: Record<string, string>): Settings => new Settings({}, { env: (k) => vars[k] });
const get = (s: Settings, field: string): unknown =>
  (s as unknown as Record<string, unknown>)[camel(field)];

/** Non-finite floats are written as their Python repr; JSON-comparable values pass through. */
const value = (v: unknown): unknown =>
  typeof v === "number" && !Number.isFinite(v)
    ? { float: Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf" }
    : { value: v };

getLogger("continuum.config").disabled = true; // the scheme warning is not under test here

defineArea("settings", {
  fields: (i) => {
    const entry = SETTINGS_FIELDS[i.field as keyof typeof SETTINGS_FIELDS] as readonly unknown[];
    const [type, def, choices] = entry;
    return {
      env: i.field.toUpperCase(),
      type,
      default: def,
      ...(choices ? { choices } : {}),
    };
  },
  "env-parse": (i) => {
    try {
      return value(get(load(i.env), i.field));
    } catch {
      return { invalid: true };
    }
  },
  defaults: (i) => {
    const s = load(i.env);
    return {
      default_llm_model: s.defaultLlmModel,
      memory_llm_model: s.memoryLlmModel,
      context_summarization_model: s.contextSummarizationModel,
    };
  },
  repr: (i) => load(i.env).repr(),
  "milvus-uri": (i) => resolveMilvusUri(i.uri, i.host, i.port),
});
