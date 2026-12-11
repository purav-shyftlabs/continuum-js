// Port of continuum/observability/tracing.py: Trace / Span / GenerationSpan wrappers over provider
// clients, their data models, and TracingManager (spec 06 §3.6, §4.10). Methods keep the Python
// keyword names as snake_case options; the Langfuse JS SDK receives camelCase bodies (spec 06 §4.2).
// The data models live in tracing-data.ts, TracingManager in tracing-manager.ts.
import { getLogger } from "@shyftlabs/continuum-core";
import type { ObservationClient } from "./trace-context.js";
import { GenerationData, SpanData, SpanLevel, type TraceData } from "./tracing-data.js";

export * from "./tracing-data.js";

const logger = getLogger("continuum.observability.tracing");

type Meta = Record<string, unknown>;
type Client = ObservationClient | null;

/** Options of `Span.update` / `Span.end`. */
export interface SpanUpdateOptions {
  name?: string | null;
  input?: unknown;
  output?: unknown;
  metadata?: Meta | null;
  level?: SpanLevel | null;
  status_message?: string | null;
}

/** Options of the child `span()` methods. */
export interface ChildSpanOptions {
  input?: unknown;
  metadata?: Meta | null;
  level?: SpanLevel;
}

/** Options of the `generation()` methods. */
export interface ChildGenerationOptions {
  model?: string | null;
  model_parameters?: Meta | null;
  input?: unknown;
  metadata?: Meta | null;
}

/** Options of the `event()` methods. */
export interface EventCallOptions {
  input?: unknown;
  output?: unknown;
  metadata?: Meta | null;
  level?: SpanLevel;
}

/** Options of the `score()` methods. */
export interface ScoreCallOptions {
  comment?: string | null;
  data_type?: string | null;
}

/** Options of `GenerationSpan.update` / `end`. */
export interface GenerationUpdateOptions extends SpanUpdateOptions {
  model?: string | null;
  model_parameters?: Meta | null;
  usage_prompt_tokens?: number | null;
  usage_completion_tokens?: number | null;
  usage_total_tokens?: number | null;
}

/** Options of `Trace.update`. */
export interface TraceUpdateOptions {
  name?: string | null;
  user_id?: string | null;
  session_id?: string | null;
  input?: unknown;
  output?: unknown;
  metadata?: Meta | null;
  tags?: string[] | null;
  public?: boolean | null;
}

/** Calls the SDK and logs a warning instead of throwing. */
function safe<T>(what: string, fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    logger.warning(what, e);
    return null;
  }
}

/** Apply the locally kept span fields: only truthy / non-null values; metadata is merged. */
function applySpan(data: SpanData, o: SpanUpdateOptions): void {
  if (o.name) data.name = o.name;
  if (o.input != null) data.input = o.input;
  if (o.output != null) data.output = o.output;
  if (o.metadata && Object.keys(o.metadata).length > 0) Object.assign(data.metadata, o.metadata);
  if (o.level) data.level = o.level;
  if (o.status_message) data.status_message = o.status_message;
}

function childSpan(client: ObservationClient | null, name: string, o: ChildSpanOptions): Span {
  const lvl = o.level ?? SpanLevel.DEFAULT;
  const data = SpanData({ name, input: o.input, metadata: o.metadata || {}, level: lvl });
  const body = { id: data.id, name, input: o.input, metadata: o.metadata, level: lvl };
  const sdk = client
    ? (safe("Failed to create Langfuse child span: %s", () => client.span(body)) as Client)
    : null;
  return new Span(sdk, data);
}

function childGeneration(
  client: ObservationClient | null,
  name: string,
  o: ChildGenerationOptions,
): GenerationSpan {
  const data = GenerationData({
    name,
    model: o.model,
    model_parameters: o.model_parameters || {},
    input: o.input,
    metadata: o.metadata || {},
  });
  const body = {
    id: data.id,
    name,
    model: o.model,
    modelParameters: o.model_parameters,
    input: o.input,
    metadata: o.metadata,
  };
  const sdk = client
    ? (safe("Failed to create Langfuse generation: %s", () => client.generation(body)) as Client)
    : null;
  return new GenerationSpan(sdk, data);
}

function sendEvent(client: ObservationClient | null, name: string, o: EventCallOptions): void {
  if (!client) return;
  const { input, output, metadata, level: lvl = SpanLevel.DEFAULT } = o;
  safe("Failed to log Langfuse event: %s", () =>
    client.event({ name, input, output, metadata, level: lvl }),
  );
}

function sendScore(
  client: ObservationClient | null,
  name: string,
  value: number,
  o: ScoreCallOptions,
): void {
  if (!client) return;
  safe("Failed to add Langfuse score: %s", () =>
    client.score({ name, value, comment: o.comment, dataType: o.data_type }),
  );
}

/** A span within a trace: a unit of work such as a tool invocation or a processing step. */
export class Span {
  _langfuseSpan: Client;
  _data: SpanData;
  _children: (Span | GenerationSpan)[] = [];

  constructor(langfuseSpan: Client, data: SpanData) {
    this._langfuseSpan = langfuseSpan;
    this._data = data;
  }

  /** The span ID. */
  get id(): string {
    return this._data.id;
  }

  /** The span name. */
  get name(): string {
    return this._data.name;
  }

  /** Update span data. */
  update(o: SpanUpdateOptions = {}): this {
    applySpan(this._data, o);
    const c = this._langfuseSpan;
    if (c) {
      const { name, input, output, metadata } = o;
      const body = { name, input, output, metadata, level: o.level || null };
      safe("Failed to update Langfuse span: %s", () =>
        c.update({ ...body, statusMessage: o.status_message }),
      );
    }
    return this;
  }

  /** End the span. */
  end(o: Omit<SpanUpdateOptions, "name" | "input"> = {}): void {
    this._data.end_time = new Date();
    applySpan(this._data, o);
    const c = this._langfuseSpan;
    if (c) {
      const { output, metadata } = o;
      safe("Failed to end Langfuse span: %s", () =>
        c.end({ output, metadata, level: o.level || null, statusMessage: o.status_message }),
      );
    }
  }

  /** Create a child span (its data id is passed to the provider as the span id). */
  span(name: string, o: ChildSpanOptions = {}): Span {
    const child = childSpan(this._langfuseSpan, name, o);
    this._children.push(child);
    return child;
  }

  /** Create a generation (LLM call) span. */
  generation(name: string, o: ChildGenerationOptions = {}): GenerationSpan {
    const child = childGeneration(this._langfuseSpan, name, o);
    this._children.push(child);
    return child;
  }

  /** Log an event within this span. */
  event(name: string, o: EventCallOptions = {}): void {
    sendEvent(this._langfuseSpan, name, o);
  }

  /** Add a score to this span. */
  score(name: string, value: number, o: ScoreCallOptions = {}): void {
    sendScore(this._langfuseSpan, name, value, o);
  }
}

/** Usage for the SDK, only when any token count is truthy; nulls dropped. */
function usageBody(o: GenerationUpdateOptions): Record<string, number> | null {
  const { usage_prompt_tokens: p, usage_completion_tokens: c, usage_total_tokens: t } = o;
  if (!(p || c || t)) return null;
  const usage = { promptTokens: p, completionTokens: c, totalTokens: t };
  return Object.fromEntries(Object.entries(usage).filter(([, v]) => v != null)) as Record<
    string,
    number
  >;
}

function applyGeneration(data: GenerationData, o: GenerationUpdateOptions): void {
  applySpan(data, o);
  if (o.model) data.model = o.model;
  if (o.model_parameters && Object.keys(o.model_parameters).length > 0)
    Object.assign(data.model_parameters, o.model_parameters);
  if (o.usage_prompt_tokens != null) data.usage_prompt_tokens = o.usage_prompt_tokens;
  if (o.usage_completion_tokens != null) data.usage_completion_tokens = o.usage_completion_tokens;
  if (o.usage_total_tokens != null) data.usage_total_tokens = o.usage_total_tokens;
}

/** An LLM generation span with model, token usage and cost information. */
export class GenerationSpan {
  _langfuseGeneration: Client;
  _data: GenerationData;

  constructor(langfuseGeneration: Client, data: GenerationData) {
    this._langfuseGeneration = langfuseGeneration;
    this._data = data;
  }

  /** The generation ID. */
  get id(): string {
    return this._data.id;
  }

  /** The generation name. */
  get name(): string {
    return this._data.name;
  }

  /** Update generation data. */
  update(o: GenerationUpdateOptions = {}): this {
    applyGeneration(this._data, o);
    const c = this._langfuseGeneration;
    if (c) {
      safe("Failed to update Langfuse generation: %s", () =>
        c.update({
          name: o.name,
          model: o.model,
          modelParameters: o.model_parameters,
          input: o.input,
          output: o.output,
          metadata: o.metadata,
          level: o.level || null,
          statusMessage: o.status_message,
          usage: usageBody(o),
        }),
      );
    }
    return this;
  }

  /** End the generation. */
  end(
    o: Omit<GenerationUpdateOptions, "name" | "input" | "model" | "model_parameters"> = {},
  ): void {
    this._data.end_time = new Date();
    applyGeneration(this._data, o);
    const c = this._langfuseGeneration;
    if (c) {
      safe("Failed to end Langfuse generation: %s", () =>
        c.end({
          output: o.output,
          metadata: o.metadata,
          level: o.level || null,
          statusMessage: o.status_message,
          usage: usageBody(o),
        }),
      );
    }
  }

  /** Add a score to this generation. */
  score(name: string, value: number, o: ScoreCallOptions = {}): void {
    sendScore(this._langfuseGeneration, name, value, o);
  }
}

/** A trace: one agent run / user query cycle grouping its spans and events. */
export class Trace {
  _langfuseTrace: Client;
  _data: TraceData;
  _spans: Span[] = [];
  _generations: GenerationSpan[] = [];

  constructor(langfuseTrace: Client, data: TraceData) {
    this._langfuseTrace = langfuseTrace;
    this._data = data;
  }

  /** The trace ID. */
  get id(): string {
    return this._data.id;
  }

  /** The trace name. */
  get name(): string {
    return this._data.name;
  }

  /** The underlying Langfuse trace client. */
  get langfuseTrace(): Client {
    return this._langfuseTrace;
  }

  /** Update trace data; tags are extended. */
  update(o: TraceUpdateOptions = {}): this {
    const d = this._data;
    if (o.name) d.name = o.name;
    if (o.user_id) d.user_id = o.user_id;
    if (o.session_id) d.session_id = o.session_id;
    if (o.input != null) d.input = o.input;
    if (o.output != null) d.output = o.output;
    if (o.metadata && Object.keys(o.metadata).length > 0) Object.assign(d.metadata, o.metadata);
    if (o.tags && o.tags.length > 0) d.tags.push(...o.tags);
    if (o.public != null) d.public = o.public;
    const c = this._langfuseTrace;
    if (c) {
      const { name, input, output, metadata, tags } = o;
      safe("Failed to update Langfuse trace: %s", () =>
        c.update({
          name,
          userId: o.user_id,
          sessionId: o.session_id,
          input,
          output,
          metadata,
          tags,
          public: o.public,
        }),
      );
    }
    return this;
  }

  /** Create a span within this trace. */
  span(name: string, o: ChildSpanOptions = {}): Span {
    const span = childSpan(this._langfuseTrace, name, o);
    this._spans.push(span);
    return span;
  }

  /** Create a generation (LLM call) span within this trace. */
  generation(name: string, o: ChildGenerationOptions = {}): GenerationSpan {
    const gen = childGeneration(this._langfuseTrace, name, o);
    this._generations.push(gen);
    return gen;
  }

  /** Log an event in this trace. */
  event(name: string, o: EventCallOptions = {}): void {
    sendEvent(this._langfuseTrace, name, o);
  }

  /** Add a score to this trace. */
  score(name: string, value: number, o: ScoreCallOptions = {}): void {
    sendScore(this._langfuseTrace, name, value, o);
  }

  /** The URL to view this trace in the Langfuse UI, or null. */
  getTraceUrl(): string | null {
    try {
      return this._langfuseTrace?.getTraceUrl?.() ?? null;
    } catch {
      return null;
    }
  }
}
