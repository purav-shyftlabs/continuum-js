// Port of continuum/agent/smart_layer/runner_facade.py: classify + complete for a model_tier
// RouterAgent turn (golden cases in conformance/fixtures/workflow/model-tier.json).
import { env, getLogger, pyRound, pyStrip, settings } from "@shyftlabs/continuum-core";
import { contentText, LLMConfig } from "@shyftlabs/continuum-llm";
import type { RouterConfig } from "../config-workflow.js";
import { enrichConfigForGateway } from "../execution/executor-helpers.js";
import type { RunContext } from "../types/run-context.js";
import { pyError } from "../utils/py-compat.js";
import { classifyProductTier, type SmartLayerLlmClient } from "./classifier.js";
import { buildModelTierMessages, completeNonStream, temperatureForTier } from "./completion.js";
import { effectiveCompletionModel, resolveModelForTier } from "./resolve.js";
import { ModelTierResult, type ProductTier, StreamYield, tierDispatchPriority } from "./types.js";

const logger = getLogger("continuum.agent.smart_layer.runner_facade");

type Dict = Record<string, unknown>;

/** The LLM client a model_tier turn calls (`chat` for the classifier/fallback, `chatStream`). */
export interface ModelTierLlmClient extends SmartLayerLlmClient {
  chatStream(
    messages: Dict[],
    options?: { config?: LLMConfig },
  ): AsyncIterable<{ content?: string | null }>;
}

/** The RouterAgent fields a model_tier turn reads. */
export interface ModelTierAgent {
  instructions?: string | null;
  routerConfig: RouterConfig;
}

/** Single-turn semantics: last user message from a string or chat messages. */
export function extractLastUserText(inputData: string | Dict[], messages?: Dict[] | null): string {
  if (typeof inputData === "string") return pyStrip(inputData);
  const src = messages && messages.length > 0 ? messages : inputData;
  for (let i = src.length - 1; i >= 0; i--) {
    const m = src[i] as Dict;
    if (m.role === "user") {
      const c = m.content;
      // A part list (TS-only) routes on its text parts.
      return pyStrip(Array.isArray(c) ? contentText(c) : c ? String(c) : "");
    }
  }
  return "";
}

function routingPayload(o: {
  tier: ProductTier;
  routedModel: string;
  executionModel: string;
  classifyMs: number;
  llmMs: number;
  skippedClassifier: boolean;
  classifierSkipReason: string;
  tierClassifier: string;
  done: boolean;
}): Dict {
  return {
    tier: o.tier,
    routed_model: o.routedModel,
    execution_model: o.executionModel,
    timings_ms: { classify: pyRound(o.classifyMs, 3), llm: pyRound(o.llmMs, 3) },
    skipped_classifier: o.skippedClassifier,
    classifier_skip_reason: o.classifierSkipReason,
    tier_classifier: o.tierClassifier,
    cache_hit: false,
    similarity: null,
    done: o.done,
  };
}

/** Options of {@link runModelTierTurn}. */
export interface RunModelTierTurnOptions {
  userText: string;
  forcedTier?: ProductTier | null;
  /** The run context; when given the completion config gets the Smart Gateway metadata. */
  ctx?: RunContext | null;
}

/** Non-streaming model_tier turn: classify, then stream the completion and aggregate it. */
export async function runModelTierTurn(
  agent: ModelTierAgent,
  llmClient: ModelTierLlmClient,
  o: RunModelTierTurnOptions,
): Promise<ModelTierResult> {
  const rc = agent.routerConfig;
  if (env("ROUTER_SHADOW_MODE")) {
    logger.info(
      "ROUTER_SHADOW_MODE set: shadow dual-path is not implemented; running model_tier normally",
    );
  }
  const out = await classifyProductTier({
    userText: o.userText,
    routerConfig: rc,
    llmClient,
    forcedTier: o.forcedTier ?? null,
  });
  const tier = out.tier;
  const routedModel = resolveModelForTier(tier, rc, settings.defaultLlmModel);
  const executionModel = effectiveCompletionModel(tier, rc, settings.defaultLlmModel);
  const temperature = temperatureForTier(tier, rc);
  const maxTokens = rc.tierCompletionMaxTokens;
  const messages = buildModelTierMessages(agent.instructions, o.userText);

  const tLlm = performance.now();
  const parts: string[] = [];
  let cfg = new LLMConfig({ model: executionModel, temperature, maxTokens });
  if (o.ctx) cfg = enrichConfigForGateway(cfg, o.ctx);
  for await (const chunk of llmClient.chatStream(messages, { config: cfg })) {
    if (chunk.content) parts.push(chunk.content);
  }
  let content = pyStrip(parts.join(""));
  let llmMs = performance.now() - tLlm;

  if (!content) {
    logger.warning("model_tier stream produced no text; attempting non-stream fallback");
    const tFb = performance.now();
    content = await completeNonStream(llmClient, {
      messages,
      model: executionModel,
      temperature,
      maxTokens,
      priority: tierDispatchPriority(tier),
    });
    llmMs += performance.now() - tFb;
  }
  if (!content) throw pyError("RuntimeError", "model_tier completion produced no assistant text");

  return new ModelTierResult({
    content,
    routing: routingPayload({
      tier,
      routedModel,
      executionModel,
      classifyMs: out.classifyMs,
      llmMs,
      skippedClassifier: out.skippedClassifier,
      classifierSkipReason: out.skipReason,
      tierClassifier: rc.tierClassifier,
      done: true,
    }),
  });
}

/** Streaming model_tier turn: routing (partial), content deltas, then the final routing and done. */
export async function* streamModelTierTurn(
  agent: ModelTierAgent,
  llmClient: ModelTierLlmClient,
  o: RunModelTierTurnOptions,
): AsyncGenerator<StreamYield, void, undefined> {
  const rc = agent.routerConfig;
  if (env("ROUTER_SHADOW_MODE")) {
    logger.info(
      "ROUTER_SHADOW_MODE set: shadow dual-path is not implemented; running model_tier normally",
    );
  }
  const out = await classifyProductTier({
    userText: o.userText,
    routerConfig: rc,
    llmClient,
    forcedTier: o.forcedTier ?? null,
  });
  const tier = out.tier;
  const routedModel = resolveModelForTier(tier, rc, settings.defaultLlmModel);
  const executionModel = effectiveCompletionModel(tier, rc, settings.defaultLlmModel);
  const temperature = temperatureForTier(tier, rc);
  const maxTokens = rc.tierCompletionMaxTokens;
  const messages = buildModelTierMessages(agent.instructions, o.userText);
  const routing = (llmMs: number, done: boolean): Dict =>
    routingPayload({
      tier,
      routedModel,
      executionModel,
      classifyMs: out.classifyMs,
      llmMs,
      skippedClassifier: out.skippedClassifier,
      classifierSkipReason: out.skipReason,
      tierClassifier: rc.tierClassifier,
      done,
    });
  yield new StreamYield({ kind: "routing", routing: routing(0, false) });

  const tLlm = performance.now();
  const parts: string[] = [];
  let cfg = new LLMConfig({ model: executionModel, temperature, maxTokens });
  if (o.ctx) cfg = enrichConfigForGateway(cfg, o.ctx);
  for await (const chunk of llmClient.chatStream(messages, { config: cfg })) {
    if (chunk.content) {
      parts.push(chunk.content);
      yield new StreamYield({ kind: "content_delta", text: chunk.content });
    }
  }
  let content = pyStrip(parts.join(""));
  let llmMs = performance.now() - tLlm;

  if (!content) {
    logger.warning("model_tier stream produced no text; attempting non-stream fallback");
    const tFb = performance.now();
    content = await completeNonStream(llmClient, {
      messages,
      model: executionModel,
      temperature,
      maxTokens,
      priority: tierDispatchPriority(tier),
    });
    llmMs += performance.now() - tFb;
    if (content) yield new StreamYield({ kind: "content_delta", text: content });
  }
  if (!content) throw pyError("RuntimeError", "model_tier completion produced no assistant text");

  const final = routing(llmMs, true);
  yield new StreamYield({ kind: "routing", routing: final });
  yield new StreamYield({ kind: "done", routing: final });
}
