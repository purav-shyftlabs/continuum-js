// Port of playground/temporal-leadflow/schemas.py: pydantic models as zod schemas.
import { isPlainObject, pyRound } from "@shyftlabs/continuum-core";
import { defineOutputSchema, type OutputSchema } from "@shyftlabs/continuum-llm";
import { z } from "zod";

const optStr = z.string().nullable().default("");

/** Pydantic's before-validator `_round_score`: `round(float(v))`, or 5 for None. */
function roundScore(lead: unknown): unknown {
  if (!isPlainObject(lead) || !("score" in lead)) return lead;
  const v = lead.score;
  const f = typeof v === "string" && v.trim() === "" ? Number.NaN : Number(v);
  return { ...lead, score: v == null ? 5 : pyRound(f) };
}

export const ScoredLead = z.object({
  rank: z.number().int().default(1),
  name: z.string().default(""),
  address: optStr,
  phone: optStr,
  website: optStr,
  description: optStr,
  score: z.number().int().min(1).max(10).default(5),
  score_reason: optStr,
  outreach_hook: optStr,
  sources: z.array(z.string()).default(() => []),
});
export type ScoredLead = z.infer<typeof ScoredLead>;

const rankedLeadListShape = z.object({
  niche: z.string().default(""),
  location: z.string().default(""),
  total: z.number().int().default(0),
  leads: z.array(z.preprocess(roundScore, ScoredLead)).default(() => []),
});
export type RankedLeadList = z.infer<typeof rankedLeadListShape>;

// The playground's zod (3.25, for @hono/zod-validator) is a separate copy from the SDK's 3.23 with
// the same runtime shape; only the declared types differ, so the schema crosses over with a cast.
type SdkZodObject = Parameters<typeof defineOutputSchema>[1];

/** The scoring agent's output schema. */
export const RankedLeadList: OutputSchema = defineOutputSchema(
  "RankedLeadList",
  rankedLeadListShape as unknown as SdkZodObject,
);

/**
 * `RankedLeadList.model_validate(data).model_dump()`: validates, then applies the model validator
 * `_fill_total` (total = number of leads when it is 0). Throws on invalid data.
 * shortcut: `_fill_total` runs here, not inside the zod schema (defineOutputSchema needs a plain
 * object), so the runner's structured_output keeps the model's total; move it if a reader needs it.
 */
export function parseRankedLeadList(data: unknown): RankedLeadList {
  const list = rankedLeadListShape.parse(data);
  if (list.total === 0 && list.leads.length) list.total = list.leads.length;
  return list;
}

export const CallOutcome = {
  MEETING_BOOKED: "meeting_booked",
  VOICEMAIL: "voicemail",
  NOT_INTERESTED: "not_interested",
  NO_ANSWER: "no_answer",
  CALLBACK_REQUESTED: "callback_requested",
} as const;
export type CallOutcome = (typeof CallOutcome)[keyof typeof CallOutcome];

export const VoiceCallResult = z.object({
  lead_name: z.string(),
  phone: z.string().default(""),
  outcome: z
    .enum(Object.values(CallOutcome) as [CallOutcome, ...CallOutcome[]])
    .default("no_answer"),
  transcript: z.string().default(""),
  meeting_time: z.string().default(""),
  notes: z.string().default(""),
});
export type VoiceCallResult = z.infer<typeof VoiceCallResult>;
