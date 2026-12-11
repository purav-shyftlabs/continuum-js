// Tier classification: fixed slots, host JSON classifier, remote Qwen, or local Qwen
// (continuum.agent.smart_layer.classifier).
import { pyStrip, settings } from "@shyftlabs/continuum-core";
import { type LLMClient, LLMConfig } from "@shyftlabs/continuum-llm";
import type { RouterConfig } from "../config-workflow.js";
import { CLASSIFIER_SYSTEM_PROMPT } from "./defaults.js";
import { TierClassifierError } from "./errors.js";
import { heuristicTier } from "./heuristics.js";
import { parseClassifierTierStrict } from "./json-parse.js";
import { ClassifyOutcome, type ProductTier } from "./types.js";

/** The `chat` surface the classifier and completion helpers call. */
export type SmartLayerLlmClient = Pick<LLMClient, "chat">;

const DEFAULT_CLASSIFIER_MODEL = "gpt-4o-mini";
/** Default base URL when tier_classifier=qwen and LLM_ROUTE_ROUTER_* / tier_router_* are omitted. */
export const DEFAULT_HF_ROUTER_API_BASE = "https://router.huggingface.co/v1";
/** Default classifier model for tier_classifier=qwen. */
export const DEFAULT_HF_TIER_CLASSIFIER_MODEL = "Qwen/Qwen3-4B-Instruct-2507:fastest";

// Modes that send classification to a dedicated HTTP endpoint (HF router or local server). Keyword
// heuristics must not short-circuit these, or the configured classifier is never contacted.
const ROUTED_HTTP_CLASSIFIER_MODES = new Set(["qwen", "qwen_local"]);

const strip = (s: string | null | undefined): string => pyStrip(s || "");

/** Build the LLMConfig of the tier classifier call (OpenAI-compatible chat completions). */
export function classifierLlmConfig(routerConfig: RouterConfig, mode: string): LLMConfig {
  const explicitModel = strip(routerConfig.tierClassifierLlmModel);
  const envRouterModel = strip(settings.llmRouteRouterModel);
  const envLocalModel = strip(settings.llmRouteLocalRouterModel);

  let clsModel: string;
  if (mode === "qwen") {
    clsModel = explicitModel || envRouterModel || DEFAULT_HF_TIER_CLASSIFIER_MODEL;
  } else if (mode === "qwen_local") {
    // Prefer explicit/rc, then LOCAL_ROUTER_MODEL (MLX), then HF ROUTER_MODEL fallback.
    clsModel = explicitModel || envLocalModel || envRouterModel;
    if (!clsModel) {
      throw new TierClassifierError(
        "tier_classifier=qwen_local requires tier_classifier_llm_model, LLM_ROUTE_LOCAL_ROUTER_MODEL " +
          "(e.g. mlx-community/Qwen2.5-3B-Instruct-4bit), or LLM_ROUTE_ROUTER_MODEL.",
      );
    }
  } else {
    clsModel = explicitModel || DEFAULT_CLASSIFIER_MODEL;
  }

  let clsConfig = new LLMConfig({
    model: clsModel,
    temperature: routerConfig.tierClassifierTemperature,
    maxTokens: routerConfig.tierClassifierMaxTokens,
    jsonMode: true,
  });

  let apiBase: string | null = null;
  let apiKey: string | null = null;
  const hasRemoteKey = (): boolean =>
    Boolean(
      strip(routerConfig.tierRouterApiKey) ||
        strip(settings.llmRouteRouterApiKey) ||
        strip(settings.hfApiKey),
    );
  if (mode === "qwen") {
    apiBase =
      strip(routerConfig.tierRouterApiBase) ||
      strip(settings.llmRouteRouterApiBase) ||
      DEFAULT_HF_ROUTER_API_BASE;
    apiKey =
      strip(routerConfig.tierRouterApiKey) ||
      strip(settings.llmRouteRouterApiKey) ||
      strip(settings.hfApiKey) ||
      null;
  } else if (mode === "qwen_local") {
    // Never tier_router_api_base here: that slot is for remote Qwen (HF).
    apiBase =
      strip(routerConfig.tierLocalRouterApiBase) ||
      strip(settings.llmRouteLocalRouterApiBase) ||
      null;
    // The raw setting (not stripped, may be None), as in Python.
    apiKey = strip(routerConfig.tierLocalRouterApiKey) || settings.llmRouteLocalRouterApiKey;
  }
  // gpt_4o_mini and any other mode: always the host LLM stack, never the remote router URL.

  if (apiBase) clsConfig = clsConfig.withOverrides({ apiBase, apiKey });

  if (mode === "qwen" && !hasRemoteKey()) {
    throw new TierClassifierError(
      "tier_classifier=qwen requires HF_API_KEY, tier_router_api_key, or LLM_ROUTE_ROUTER_API_KEY " +
        "(OpenAI is not used for this classifier call).",
    );
  }
  if (mode === "qwen_local" && !strip(clsConfig.apiBase)) {
    throw new TierClassifierError(
      "tier_classifier=qwen_local requires tier_local_router_api_base or " +
        "LLM_ROUTE_LOCAL_ROUTER_API_BASE (local OpenAI-compatible classifier URL only; " +
        "remote HF URL belongs in tier_router_api_base for mode=qwen).",
    );
  }
  return clsConfig;
}

/** Arguments of {@link classifyProductTier}. */
export interface ClassifyProductTierOptions {
  userText: string;
  routerConfig: RouterConfig;
  llmClient: SmartLayerLlmClient;
  forcedTier?: ProductTier | null;
}

/**
 * Choose the product tier using the heuristic shortcut (not for qwen / qwen_local) and/or the
 * classifier LLM. For `qwen` and `qwen_local` the configured classifier endpoint is always used
 * when this function reaches the LLM path.
 */
export async function classifyProductTier(o: ClassifyProductTierOptions): Promise<ClassifyOutcome> {
  const t0 = performance.now();
  const skip = (tier: ProductTier, skipReason: ClassifyOutcome["skipReason"]): ClassifyOutcome =>
    new ClassifyOutcome({
      tier,
      skippedClassifier: true,
      classifyMs: performance.now() - t0,
      skipReason,
    });

  if (o.forcedTier != null) return skip(o.forcedTier, "forced_tier");
  const rc = o.routerConfig;
  const mode = rc.tierClassifier;
  if (mode === "light_only") return skip("fast", "light_only");
  if (mode === "heavy_only") return skip("balanced", "heavy_only");
  if (rc.tierClassifierHeuristicShortcut && !ROUTED_HTTP_CLASSIFIER_MODES.has(mode)) {
    const h = heuristicTier(o.userText);
    if (h !== null) return skip(h, "heuristic_shortcut");
  }

  const userPrompt = `User message:\n"""${pyStrip(o.userText)}"""\n\nJSON tier classification:`;
  const config = classifierLlmConfig(rc, mode);
  const resp = await o.llmClient.chat(
    [
      { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
    { config, autoSession: false },
  );
  return new ClassifyOutcome({
    tier: parseClassifierTierStrict(resp.content),
    skippedClassifier: false,
    classifyMs: performance.now() - t0,
    skipReason: "classifier_llm",
  });
}
