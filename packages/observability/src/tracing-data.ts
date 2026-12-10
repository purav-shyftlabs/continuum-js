// Data models from continuum/observability/tracing.py: SpanLevel, SpanKind and the pydantic
// TraceData / SpanData / GenerationData as zod-validated factories (spec 06 §4.10).
import { z } from "zod";

/** Log level for spans. */
export const SpanLevel = {
  DEBUG: "DEBUG",
  DEFAULT: "DEFAULT",
  WARNING: "WARNING",
  ERROR: "ERROR",
} as const;
/** A {@link SpanLevel} value. */
export type SpanLevel = (typeof SpanLevel)[keyof typeof SpanLevel];

/** Type of span. */
export const SpanKind = { SPAN: "span", GENERATION: "generation", EVENT: "event" } as const;
/** A {@link SpanKind} value. */
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

const level = z.enum(["DEBUG", "DEFAULT", "WARNING", "ERROR"]);
const id = z.string().default(() => crypto.randomUUID());
const opt = <T extends z.ZodTypeAny>(t: T) => t.nullable().default(null);
const meta = z.record(z.unknown()).default(() => ({}));
const any = z.unknown().default(null);

/** Data model for a trace (pydantic `TraceData`). */
export interface TraceData {
  id: string;
  name: string;
  user_id: string | null;
  session_id: string | null;
  input?: unknown;
  output?: unknown;
  metadata: Record<string, unknown>;
  tags: string[];
  version: string | null;
  release: string | null;
  public: boolean;
}

/** Data model for a span. */
export interface SpanData {
  id: string;
  name: string;
  start_time: Date;
  end_time: Date | null;
  input?: unknown;
  output?: unknown;
  metadata: Record<string, unknown>;
  level: SpanLevel;
  status_message: string | null;
  version: string | null;
}

/** Data model for a generation (LLM call) span. */
export interface GenerationData extends SpanData {
  model: string | null;
  model_parameters: Record<string, unknown>;
  usage_prompt_tokens: number | null;
  usage_completion_tokens: number | null;
  usage_total_tokens: number | null;
  usage_input_cost: number | null;
  usage_output_cost: number | null;
  usage_total_cost: number | null;
}

/** Constructor input: `name` plus any field (null/undefined take the default, as in pydantic). */
type Input<T> = { name: string } & { [K in keyof T]?: T[K] | null | undefined };

const TraceDataSchema: z.ZodType<TraceData, z.ZodTypeDef, unknown> = z.object({
  id,
  name: z.string(),
  user_id: opt(z.string()),
  session_id: opt(z.string()),
  input: any,
  output: any,
  metadata: meta,
  tags: z.array(z.string()).default(() => []),
  version: opt(z.string()),
  release: opt(z.string()),
  public: z.boolean().default(false),
});

const spanShape = {
  id,
  name: z.string(),
  start_time: z.date().default(() => new Date()),
  end_time: opt(z.date()),
  input: any,
  output: any,
  metadata: meta,
  level: level.default("DEFAULT"),
  status_message: opt(z.string()),
  version: opt(z.string()),
};
const SpanDataSchema: z.ZodType<SpanData, z.ZodTypeDef, unknown> = z.object(spanShape);

const GenerationDataSchema: z.ZodType<GenerationData, z.ZodTypeDef, unknown> = z.object({
  ...spanShape,
  model: opt(z.string()),
  model_parameters: meta,
  usage_prompt_tokens: opt(z.number().int()),
  usage_completion_tokens: opt(z.number().int()),
  usage_total_tokens: opt(z.number().int()),
  usage_input_cost: opt(z.number()),
  usage_output_cost: opt(z.number()),
  usage_total_cost: opt(z.number()),
});

/** Build a validated {@link TraceData} (new uuid id unless given); invalid input throws ZodError. */
export const TraceData = (input: Input<TraceData>): TraceData => TraceDataSchema.parse(input);
/** Build a validated {@link SpanData}. */
export const SpanData = (input: Input<SpanData>): SpanData => SpanDataSchema.parse(input);
/** Build a validated {@link GenerationData}. */
export const GenerationData = (input: Input<GenerationData>): GenerationData =>
  GenerationDataSchema.parse(input);
