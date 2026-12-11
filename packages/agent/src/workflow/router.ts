// Port of continuum/agent/workflow/router.py: RouterAgent routes a request to a registered
// specialist (custom_router, rule_based, llm, hybrid, system_one_classifier; model_tier is run by
// the runner through the smart layer).
import {
  getLogger,
  locateContainer,
  logContent,
  pyFixed,
  pyFloatRepr,
  pyLen,
  pyRepr,
  pySlice,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { SpanScope } from "@shyftlabs/continuum-observability";
import {
  ChoiceQuestion,
  classify,
  requireBackend,
  SystemOneError,
  systemOneDisabled,
} from "@shyftlabs/continuum-system-one";
import { StepKind, type TraceRecorder } from "@shyftlabs/continuum-trace";
import { BaseAgent } from "../base.js";
import type { BaseAgentInit } from "../base-types.js";
import { RouterConfig, type RoutingStrategy } from "../config-workflow.js";
import { AgentNotFoundError, NoRouteFoundError } from "../exceptions.js";
import { MODEL_TIER_DEFAULT_INSTRUCTIONS } from "../smart-layer/defaults.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import { ROUTER_AGENT, Route } from "../types/workflow.js";
import { publishActivePolicy } from "../utils/context-utils.js";
import { linkLineage } from "./forkable.js";
import type { WorkflowLlmClient, WorkflowResumeOptions, WorkflowRunner } from "./types.js";

const logger = getLogger("continuum.agent.workflow.router");

type Dict = Record<string, unknown>;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** `name` appears in `text` whole: not as part of a longer word or name (Python `(?<![\w-])`). */
function names(text: string, name: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(name)}(?![\\p{L}\\p{N}_-])`, "u").test(
    text,
  );
}

// shortcut: JS toLowerCase applies the final-sigma rule Python's str.lower() does not; add a
// pyLower to core if route names or requests with a word-final capital sigma matter.
const lower = (s: string): string => s.toLowerCase();

/** A custom routing function: `(inputText, routes) => agent name or null`. */
export type CustomRouter = (inputText: string, routes: Route[]) => string | null | undefined;

/** Constructor fields of {@link RouterAgent}. */
export interface RouterAgentInit extends BaseAgentInit {
  /** Routes to available specialists. */
  routes?: Route[];
  /** Fallback agent if no route matches. */
  fallbackAgentName?: string | null;
  routerConfig?: RouterConfig;
  customRouter?: CustomRouter | null;
}

/** Options of {@link RouterAgent.route}. */
export interface RouteOptions {
  llmClient?: WorkflowLlmClient | null;
  context?: RunContext | null;
}

/**
 * Routes requests to the appropriate specialist agent: LLM-based, rule-based, hybrid (rules first,
 * then LLM), a System One classifier, or the smart layer's model tiers.
 * @example new RouterAgent({ name: "triage", routes: [billingRoute], fallbackAgentName: "general" })
 */
export class RouterAgent extends BaseAgent {
  routes: Route[];
  fallbackAgentName: string | null;
  routerConfig: RouterConfig;
  customRouter: CustomRouter | null;

  constructor(init: RouterAgentInit) {
    super(init); // BaseAgent validation runs (Python calls super().__post_init__()).
    this.routes = init.routes ?? [];
    this.fallbackAgentName = init.fallbackAgentName ?? null;
    this.routerConfig = init.routerConfig ?? new RouterConfig();
    this.customRouter = init.customRouter ?? null;
    const strategy = this.routerConfig.routingStrategy;
    if (strategy === "system_one_classifier") {
      // Opted in with nothing to answer is an error here, not a silent LLM fallback at run time.
      requireBackend(this.routerConfig.systemOneBackend, { seam: `RouterAgent '${this.name}'` });
    }
    if (strategy === "model_tier") {
      if (!pyStrip(this.instructions || "")) this.instructions = MODEL_TIER_DEFAULT_INSTRUCTIONS;
    } else if (!this.instructions) {
      this.instructions = this.buildRoutingInstructions();
    }
  }

  /** Build the system prompt for routing. */
  buildRoutingInstructions(): string {
    const routesText = this.routes.map((r) => `- ${r.agentName}: ${r.description}`).join("\n");
    return `You are a routing agent that analyzes user requests and decides which specialist agent should handle them.

Available specialist agents:
${routesText}

Your task:
1. Analyze the user's request
2. Determine which specialist is best suited to handle it
3. Respond with ONLY the agent name (e.g., "billing-agent")

If the request doesn't clearly fit any specialist, respond with "none".
`;
  }

  /**
   * Pick a route, then run the chosen specialist agent. Returns the specialist's AgentResponse with
   * the router-level `agentsUsed` chain.
   */
  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext | null = null,
  ): Promise<AgentResponse> {
    const created =
      context !== null && typeof runner.ensureRecorder === "function"
        ? runner.ensureRecorder(context, this.name, inputText)
        : false;
    const result = await this.routeAndRun(inputText, runner, context, null);
    if (created && context !== null) {
      result.runId = context.runId;
      await runner.persistDecisionTrace(context, result);
    }
    return result;
  }

  /** Resolve the route (or use `forcedRoute`), record the decision, run the specialist. */
  private async routeAndRun(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext | null,
    forcedRoute: string | null,
  ): Promise<AgentResponse> {
    let target =
      forcedRoute ||
      (await this.route(inputText, {
        llmClient: (runner.llmClient ?? null) as WorkflowLlmClient | null,
        context,
      }));
    if (!target || target === "none") {
      if (!this.fallbackAgentName) {
        throw new NoRouteFoundError({ availableRoutes: this.routes.map((r) => r.agentName) });
      }
      target = this.fallbackAgentName;
    }

    // The routing decision is the resume point for a Router fork.
    (context?.recorder as TraceRecorder | null | undefined)?.record(StepKind.ROUTING, this.name, {
      agentStack: [this.name],
      input: inputText,
      decision: { route: target, forced: forcedRoute !== null },
      rationale: `routed to ${target}`,
    });

    const targetAgent = typeof runner.getAgent === "function" ? runner.getAgent(target) : null;
    if (targetAgent == null) {
      const available = this.routes.map((r) => r.agentName);
      throw new AgentNotFoundError({
        agentName: target,
        message:
          `RouterAgent '${this.name}' selected '${target}' but it isn't ` +
          "registered with the runner. Register it via " +
          "runner.register_agent(...) or the agent_registry kwarg. " +
          `Available routes: ${pyRepr(available)}`,
      });
    }

    const resp = await runner.run(targetAgent, inputText, { context });
    let chain = resp.agentsUsed?.length ? [...resp.agentsUsed] : [target];
    if (!chain.includes(this.name)) chain = [this.name, ...chain];
    return new AgentResponse({
      content: resp.content,
      structuredOutput: resp.structuredOutput,
      agentName: this.name,
      status: resp.status || ResponseStatus.SUCCESS,
      usage: resp.usage,
      turnCount: resp.turnCount,
      agentsUsed: chain,
      messages: resp.messages,
      runArtifacts: resp.runArtifacts,
    });
  }

  /**
   * Re-run the router from its routing decision. `override.route` forces a specialist ("what if
   * it had routed to X?"); `override.replace_last_user` changes the request. The parent run is
   * never mutated.
   */
  async resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse> {
    const { parentTrace, fromStep, runner, context } = o;
    const override: Dict = o.override && Object.keys(o.override).length ? o.override : {};
    const inputText = (override.replace_last_user as string) || parentTrace.userQuery;
    const forcedRoute = (override.route ?? null) as string | null;

    const created = runner.ensureRecorder(context, this.name, parentTrace.userQuery);
    if (created) linkLineage(context, parentTrace, fromStep, override, 0);

    const result = await this.routeAndRun(inputText, runner, context, forcedRoute);
    result.runId = context.runId;
    if (created) await runner.persistDecisionTrace(context, result);
    return result;
  }

  /** Determine which agent should handle the input: its name, or null when no route is found. */
  async route(inputText: string, options: RouteOptions = {}): Promise<string | null> {
    const { llmClient = null, context = null } = options;
    const availableRoutes = this.routes.map((r) => r.agentName);
    let strategy: RoutingStrategy = this.routerConfig.routingStrategy;
    if (strategy === "model_tier" && !settings.smartLayerEnabled) {
      logger.warning(
        "routing_strategy=model_tier but smart_layer_enabled=false; using llm routing instead",
      );
      strategy = "llm";
    }
    // The kill switch sends an opted-in router back to the LLM route it had before opting in.
    const killed = strategy === "system_one_classifier" && systemOneDisabled();
    if (killed) {
      logger.info("SYSTEM_ONE_DISABLED is set; router '%s' uses llm routing", this.name);
      strategy = "llm";
    }

    const scope = new SpanScope("router.route", {
      input: { input_preview: pySlice(inputText, 0, 200), strategy },
      metadata: {
        router_name: this.name,
        available_routes: availableRoutes,
        fallback_agent: this.fallbackAgentName,
      },
    });
    return scope.runAsync(async (span) => {
      const pick = (result: string | null, output: Dict): string | null => {
        span.setOutput(output);
        this.stampPriority(result, context);
        return result;
      };
      if (strategy === "model_tier") {
        span.setOutput({ selected_route: null, method: "model_tier_runner" });
        return null;
      }
      if (this.customRouter) {
        const result = this.customRouter(inputText, this.routes);
        if (result) return pick(result, { selected_route: result, method: "custom_router" });
      }
      if (strategy === "rule_based") {
        const result = this.ruleBasedRoute(inputText);
        return pick(result, { selected_route: result, method: "rule_based" });
      }
      if (strategy === "llm") {
        const result = await this.llmRoute(inputText, llmClient);
        const output: Dict = { selected_route: result, method: "llm" };
        if (killed) output.decided_by = "legacy";
        return pick(result, output);
      }
      if (strategy === "system_one_classifier") {
        const [result, output] = await this.systemOneRoute(inputText);
        return pick(result, output);
      }
      if (strategy === "hybrid") {
        const ruleResult = this.ruleBasedRoute(inputText);
        if (ruleResult)
          return pick(ruleResult, { selected_route: ruleResult, method: "hybrid_rule" });
        const llmResult = await this.llmRoute(inputText, llmClient);
        return pick(llmResult, { selected_route: llmResult, method: "hybrid_llm" });
      }
      span.setOutput({ selected_route: null, method: "none" });
      return null;
    });
  }

  /** Stamp `RunContext.priority` from the selected route's dispatch_priority. */
  stampPriority(
    agentName: string | null | undefined,
    context: RunContext | null | undefined,
  ): void {
    if (context == null || agentName == null) return;
    const route = this.getRoute(agentName);
    if (route !== null) context.priority = route.dispatchPriority;
  }

  /** Route by rules: callable conditions, substring conditions, then description keywords. */
  ruleBasedRoute(inputText: string): string | null {
    const inputLower = lower(inputText);
    const sorted = [...this.routes].sort((a, b) => b.priority - a.priority); // stable
    for (const route of sorted) {
      const cond = route.condition as unknown;
      if (typeof cond === "function") {
        if ((cond as (t: string) => unknown)(inputText)) return route.agentName;
      } else if (typeof cond === "string") {
        if (inputLower.includes(lower(cond))) return route.agentName;
      } else {
        // Word characters only, so punctuation in the description does not bleed into a keyword.
        const keywords = lower(route.description).match(/[\p{L}\p{N}_]+/gu) ?? [];
        if (keywords.some((kw) => pyLen(kw) > 3 && inputLower.includes(kw))) return route.agentName;
      }
    }
    return null;
  }

  /**
   * Route with a System One Choice over the route names plus "none". A classifier that cannot
   * answer means "no route" (the fallback agent), never a switch to the LLM.
   */
  private async systemOneRoute(inputText: string): Promise<[string | null, Dict]> {
    // Plain statements, because an NLI backend judges premise + hypothesis only.
    const labels = new Map<string, string>();
    for (const r of this.routes) {
      const about = (r.description || r.agentName).replace(/[. ]+$/u, "");
      labels.set(r.agentName, `This request is about ${about}.`);
    }
    if (!labels.has("none")) labels.set("none", "This request is about something else.");
    const question = new ChoiceQuestion({
      instructions: "Which agent should handle this request?",
      labels,
    });
    const base = { method: "system_one_classifier" };
    let resp: Awaited<ReturnType<typeof classify>>;
    try {
      resp = await classify(
        inputText,
        { route: question },
        { spec: this.routerConfig.systemOneBackend },
      );
    } catch (e) {
      if (!(e instanceof SystemOneError)) throw e;
      const name = (e as Error).name;
      logger.warning(
        "System One routing failed for router '%s' (%s); treating it as no route",
        this.name,
        name,
      );
      return [null, { ...base, selected_route: null, decided_by: "fallback", error: name }];
    }

    const answer = resp.choice("route");
    let selected: string | null = answer.label === "none" ? null : answer.label;
    // Below the floor the top route is not acted on; the confidence is the backend's own.
    const floor = this.routerConfig.systemOneMinConfidence;
    const conf = answer.confidence;
    let lowConfidence = false;
    if (floor !== null && selected !== null) {
      if (conf === null) {
        logger.warning(
          "Router '%s': backend %s reports no confidence, so " +
            "system_one_min_confidence=%s cannot be met; selecting no route",
          this.name,
          resp.provenance.backend,
          pyFloatRepr(floor),
        );
        lowConfidence = true;
      } else if (conf < floor) {
        lowConfidence = true;
      }
      if (lowConfidence) selected = null;
    }
    logger.info(
      "Router '%s' decided_by=system_one backend=%s route=%s p=%.3f confidence=%s%s",
      this.name,
      resp.provenance.backend,
      answer.label,
      answer.probabilities[answer.label] ?? 0,
      conf === null ? "n/a" : pyFixed(conf, 3),
      lowConfidence ? ` -> below min_confidence=${pyFloatRepr(floor as number)}, no route` : "",
    );
    return [
      selected,
      {
        ...base,
        selected_route: selected,
        decided_by: "system_one",
        backend: resp.provenance.backend,
        model: resp.provenance.model,
        confidence: conf,
        low_confidence: lowConfidence,
        probabilities: answer.probabilities,
      },
    ];
  }

  /** Route using LLM analysis: exactly one whole route name selects it. */
  private async llmRoute(
    inputText: string,
    llmClient: WorkflowLlmClient | null,
  ): Promise<string | null> {
    const client = llmClient ?? (locateContainer().llmClient as WorkflowLlmClient);
    try {
      const prompt = `Analyze this user request and determine which agent should handle it.

Available agents:
${this.routes.map((r) => `- ${r.agentName}: ${r.description}`).join("\n")}

User request: ${inputText}

Respond with ONLY the agent name from the list above, or "none" if no agent fits.
Agent name:`;
      const rc = this.routerConfig;
      const response = await client.chat([{ role: "user", content: prompt }], {
        config: new LLMConfig({
          model: rc.routingModel || this.model,
          temperature: rc.routingTemperature,
          maxTokens:
            rc.routingMaxTokens === null ? settings.defaultLlmMaxTokens : rc.routingMaxTokens,
        }),
        autoSession: false,
      });
      const result = lower(pyStrip(response.content || ""));
      if (!result) {
        // "" is a substring of every route name: an empty reply must not select the first route.
        logger.warning("LLM routing got an empty reply; selecting no route");
        return null;
      }
      // One whole route name selects it; a fragment, several names, or "none" plus a name is none.
      let named = this.routes.map((r) => r.agentName).filter((n) => names(result, lower(n)));
      // "billing agent" also contains the route "billing"; that is one name.
      named = named.filter((n) => !named.some((o) => o !== n && names(lower(o), lower(n))));
      const saidNone = names(result, "none");
      if (named.length === 1 && !saidNone) return named[0] ?? null;
      if (named.length === 0 && saidNone) return null;
      logger.warning(
        "LLM routing reply names no single route (%s); selecting no route",
        logContent(result),
      );
      return null;
    } catch (e) {
      logger.warning("LLM routing failed: %s", e);
      return null;
    }
  }

  /** Get a route definition by agent name. */
  getRoute(agentName: string): Route | null {
    return this.routes.find((r) => r.agentName === agentName) ?? null;
  }

  /** Add a route, replacing (moving to the end) any route with the same agent name. */
  addRoute(route: Route): void {
    this.routes = this.routes.filter((r) => r.agentName !== route.agentName);
    this.routes.push(route);
  }

  /** Remove a route by agent name; true when one was removed. */
  removeRoute(agentName: string): boolean {
    const before = this.routes.length;
    this.routes = this.routes.filter((r) => r.agentName !== agentName);
    return this.routes.length < before;
  }

  /** Convert to dictionary. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      routes: this.routes.map((r) => r.toDict()),
      fallback_agent_name: this.fallbackAgentName,
      router_config: this.routerConfig.toDict(),
    };
  }
}

RouterAgent.prototype.execute = publishActivePolicy(RouterAgent.prototype.execute);
// The brand the runner detects RouterAgent by, so it never imports this module (ESM cycle).
Object.defineProperty(RouterAgent.prototype, ROUTER_AGENT, { value: true });

/** Options of {@link createRouterAgent}. */
export interface CreateRouterAgentOptions {
  fallback?: string | null;
  strategy?: RoutingStrategy;
  /** Model for LLM routing (default: `settings.defaultLlmModel`). */
  model?: string | null;
}

/** Factory function to create a router agent from `[agentName, description]` pairs. */
export function createRouterAgent(
  name: string,
  routes: [string, string][],
  options: CreateRouterAgentOptions = {},
): RouterAgent {
  return new RouterAgent({
    name,
    routes: routes.map(([agentName, description]) => new Route({ agentName, description })),
    fallbackAgentName: options.fallback ?? null,
    model: options.model || settings.defaultLlmModel,
    routerConfig: new RouterConfig({ routingStrategy: options.strategy ?? "hybrid" }),
  });
}
