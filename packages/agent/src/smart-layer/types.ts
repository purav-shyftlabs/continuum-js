// Product tiers and smart-layer result types (continuum.agent.smart_layer.types).
import { pyStrip } from "@shyftlabs/continuum-core";

export type { TierClassifierMode } from "../config-workflow.js";

/** Why the classifier LLM was (or was not) called. */
export type ClassifierSkipReason =
  | "classifier_llm"
  | "heuristic_shortcut"
  | "forced_tier"
  | "light_only"
  | "heavy_only";

/** Product tiers, cheapest first. */
export const PRODUCT_TIERS: readonly ProductTier[] = [
  "nano",
  "fast",
  "balanced",
  "specialist",
  "frontier",
];

/** Product tier enum (Python `ProductTier(str, Enum)`). */
export const ProductTier = {
  nano: "nano",
  fast: "fast",
  balanced: "balanced",
  specialist: "specialist",
  frontier: "frontier",
} as const;
/** One of the product tier values. */
export type ProductTier = (typeof ProductTier)[keyof typeof ProductTier];

const pyTypeName = (v: unknown): string =>
  typeof v === "boolean"
    ? "bool"
    : typeof v === "number"
      ? Number.isInteger(v)
        ? "int"
        : "float"
      : Array.isArray(v)
        ? "list"
        : "dict";

/** The tier named by `value` (stripped, lowercased), or `null`. */
export function parseProductTier(value: unknown): ProductTier | null {
  if (!value || (typeof value === "object" && Object.keys(value).length === 0)) return null;
  if (typeof value !== "string") {
    // Python calls value.strip() on whatever the classifier JSON held. shortcut: JSON 1.0 parses
    // as an integer here, so it is named 'int' where Python says 'float'.
    throw Object.assign(new Error(`'${pyTypeName(value)}' object has no attribute 'strip'`), {
      name: "AttributeError",
    });
  }
  const v = pyStrip(value).toLowerCase();
  return Object.hasOwn(ProductTier, v) ? (v as ProductTier) : null;
}

const PRIORITY: Record<ProductTier, number> = {
  nano: 2,
  fast: 4,
  balanced: 5,
  specialist: 8,
  frontier: 10,
};

/** Runtime request priority for PriorityDispatcher (higher = more urgent). */
export function tierDispatchPriority(tier: ProductTier): number {
  return PRIORITY[tier];
}

/** Outcome of a single model_tier turn (classify + complete). */
export class ModelTierResult {
  content: string;
  routing: Record<string, unknown>;
  usagePromptTokens: number | null;
  usageCompletionTokens: number | null;

  constructor(init: {
    content: string;
    routing: Record<string, unknown>;
    usagePromptTokens?: number | null;
    usageCompletionTokens?: number | null;
  }) {
    this.content = init.content;
    this.routing = init.routing;
    this.usagePromptTokens = init.usagePromptTokens ?? null;
    this.usageCompletionTokens = init.usageCompletionTokens ?? null;
  }
}

/** Result of tier classification. */
export class ClassifyOutcome {
  tier: ProductTier;
  skippedClassifier: boolean;
  classifyMs: number;
  skipReason: ClassifierSkipReason;

  constructor(init: {
    tier: ProductTier;
    skippedClassifier: boolean;
    classifyMs: number;
    skipReason?: ClassifierSkipReason;
  }) {
    this.tier = init.tier;
    this.skippedClassifier = init.skippedClassifier;
    this.classifyMs = init.classifyMs;
    this.skipReason = init.skipReason ?? "classifier_llm";
  }
}

/** Internal event from streaming model_tier execution. */
export class StreamYield {
  kind: "routing" | "content_delta" | "done";
  routing: Record<string, unknown> | null;
  text: string | null;

  constructor(init: {
    kind: "routing" | "content_delta" | "done";
    routing?: Record<string, unknown> | null;
    text?: string | null;
  }) {
    this.kind = init.kind;
    this.routing = init.routing ?? null;
    this.text = init.text ?? null;
  }
}
