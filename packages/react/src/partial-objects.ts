// TS-only: structured output while it streams. Folds CONTENT_DELTA text through the tolerant
// partial-JSON parser and yields each new partial object, then one final validated object.
import { parseJsonPrefix, parsePartialJson } from "./partial-json.js";

/** The part of an event `partialObjects` reads: an `AgentEvent` or an `AgentEventDict`. */
export interface StreamEventLike {
  type: string;
  data: Record<string, unknown>;
}

/** Anything with a zod-style `parse` that returns the value or throws. */
export interface Validator<T> {
  parse(value: unknown): T;
}

/** A zod schema, or an `OutputSchema` from `defineOutputSchema` (such as `agent.outputSchema`). */
export type ObjectSchema<T> = Validator<T> | { schema: Validator<T> };

/** Every property optional, at every depth: the shape of a partial object. */
export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/** One step of {@link partialObjects}: a partial object, or the final validated one. */
export type PartialObjectUpdate<T> =
  | { done: false; object: DeepPartial<T> }
  | { done: true; object: T };

/** The text from the first `{` on: skips a preamble or a Markdown code fence. */
function jsonPart(text: string): string {
  const i = text.indexOf("{");
  return i < 0 ? "" : text.slice(i);
}

/**
 * Yield the agent's structured output as it streams: a `{ done: false, object }` update each time
 * the CONTENT_DELTA text parses to a new partial object, then one `{ done: true, object }` with
 * the full output, checked by `schema` when given. The final object is RUN_END's
 * `structured_output` when the runner set it, else the first complete JSON object in the streamed
 * text. Works on `runner.runStream(...)` server-side and on `readAgentStream(...)` in the browser.
 *
 * Errors, after the run ended: the runner's `structured_output_error` when it gave up on the
 * output, a `SyntaxError` when the text holds no complete JSON object, and the schema's own error
 * when the object does not validate. A stream that ends without RUN_END (stopped, aborted) or
 * after a RUN_ERROR event gets no final update and no error.
 *
 * shortcut: the text resets at each TOOL_CALL_START, so only the last turn's text counts; a
 * top-level JSON array or scalar output is not supported (the output must be an object). Each
 * delta re-parses the whole text (quadratic): fine for outputs of tens of KB; an incremental
 * parser is the upgrade if larger ones stream.
 */
export async function* partialObjects<T = unknown>(
  events: AsyncIterable<StreamEventLike>,
  schema?: ObjectSchema<T> | null,
): AsyncGenerator<PartialObjectUpdate<T>, void, undefined> {
  let text = "";
  let last = "";
  let structured: unknown = null;
  let structuredError: unknown = null;
  let ended = false;
  let failed = false;
  for await (const ev of events) {
    if (ev.type === "tool_call_start") text = "";
    else if (ev.type === "run_error") failed = true;
    else if (ev.type === "content_delta" && typeof ev.data.content === "string") {
      text += ev.data.content;
      const object = parsePartialJson(jsonPart(text));
      if (object === undefined) continue;
      const key = JSON.stringify(object);
      if (key === last) continue;
      last = key;
      yield { done: false, object: object as DeepPartial<T> };
    } else if (ev.type === "run_end") {
      ended = true;
      structured = ev.data.structured_output ?? null;
      structuredError = ev.data.structured_output_error ?? null;
      if (typeof ev.data.content === "string" && ev.data.content) text = ev.data.content;
    }
  }
  if (failed || !ended) return;
  let value = structured;
  if (value === null) {
    if (structuredError)
      throw new Error(`Structured output unavailable: ${String(structuredError)}`);
    const { value: parsed, complete } = parseJsonPrefix(jsonPart(text));
    if (!complete) {
      throw new SyntaxError(
        `The agent output is not a complete JSON object: ${JSON.stringify(text.slice(0, 200))}`,
      );
    }
    value = parsed;
  }
  const validator = schema ? ("parse" in schema ? schema : schema.schema) : null;
  yield { done: true, object: validator ? validator.parse(value) : (value as T) };
}
