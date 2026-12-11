// Ported from playground/gateway-multi-agent-shop/workflows.py, sections 1-10: the ten workflow
// modes (sequential, parallel, loop, scatter, supervised, planner, debate, reflection, router,
// handoff).
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentMemoryScope,
  type AgentRunner,
  BaseAgent,
  Handoff,
  MergeStrategy,
  ParallelConfig,
  PlanningConfig,
  ReflectionConfig,
  type ReflectionConfigInit,
  Route,
  RouterConfig,
  SequentialConfig,
  TerminationConfig,
  TerminationType,
} from "@shyftlabs/continuum-agent";
import {
  DebateAgent,
  DebateConfig,
  LoopAgent,
  ParallelAgent,
  PlannerAgent,
  ReflectionAgent,
  RouterAgent,
  ScatterAgent,
  SequentialAgent,
  SupervisedConfig,
  type SupervisedConfigInit,
  SupervisedSequentialAgent,
} from "@shyftlabs/continuum-agent/workflow";
import { locateContainer } from "@shyftlabs/continuum-core";
import {
  makeAnalystAgent,
  makeCartAgent,
  makeRecommendAgent,
  makeSearchAgent,
  makeSummaryAgent,
  makeSupportAgent,
  makeWriterAgent,
} from "../agents.ts";
import { BaseWorkflow, errorText, logger } from "./base.ts";
import { ParallelCoordinatorAgent, ScatterCoordinatorAgent } from "./coordinators.ts";

const noMemory = (): AgentMemoryConfig =>
  new AgentMemoryConfig({ searchMemories: false, storeMemories: false });

/** USER-scoped memory, on only when the config asks and the container's memory client is enabled. */
function userMemory(wf: BaseWorkflow): AgentMemoryConfig {
  const memoryClient = wf._container ? wf._container.memoryClient : null;
  const enabled = wf.config.enableMemory && memoryClient?.isEnabled === true;
  return new AgentMemoryConfig({
    searchMemories: enabled,
    storeMemories: enabled,
    searchScope: AgentMemoryScope.USER,
    storeScope: AgentMemoryScope.USER,
    searchLimit: 5,
  });
}

// 1. Sequential
export class SequentialShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    this._agent = new SequentialAgent({
      name: "sequential-shop",
      agents: [
        makeSearchAgent(this._tools, this._toolExecutor, m, gm),
        makeRecommendAgent(m, gm),
        makeCartAgent(this._tools, this._toolExecutor, m, gm),
        makeSummaryAgent(m, gm),
      ],
      sequentialConfig: new SequentialConfig({
        passFullHistory: true,
        pipelineContextMaxChars: null,
      }),
    });
  }
}

// 2. Parallel
const searcher = (wf: BaseWorkflow, animal: "dog" | "cat"): BaseAgent =>
  new BaseAgent({
    name: `${animal}-search-agent`,
    instructions:
      `Search for ${animal} products only. ` +
      `Use search_products with animal='${animal}'. ` +
      `For a full inventory/stock audit, call fetch_inventory with animal='${animal}' instead. ` +
      "Return a clear list of results with IDs and prices.",
    model: wf.config.model,
    gatewayMode: wf.config.gatewayMode,
    tools: wf._tools,
    toolExecutor: wf._toolExecutor,
    memoryConfig: noMemory(),
    config: new AgentConfig({ logToSession: false, sessionHistoryTurns: 0 }),
  });

export class ParallelShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    const parallel = new ParallelAgent({
      name: "parallel-inner",
      agents: [searcher(this, "dog"), searcher(this, "cat")],
      model: m,
      gatewayMode: gm,
      parallelConfig: new ParallelConfig({
        mergeStrategy: MergeStrategy.LLM_SUMMARIZE,
        summaryPrompt:
          "Combine the dog and cat product results into one short response. " +
          "List only real products with their IDs and prices. " +
          "Group by animal type. Maximum 6 bullet points total.",
      }),
    });
    const synthesiser = new BaseAgent({
      name: "parallel-synthesiser",
      instructions:
        "You are a pet shop assistant. " +
        "Given search results and the user's request, write a clear, concise response " +
        "grouped by animal type. Use product IDs and prices.",
      model: m,
      gatewayMode: gm,
      memoryConfig: userMemory(this),
      config: new AgentConfig({ logToSession: false }),
    });
    this._agent = new ParallelCoordinatorAgent({ name: "parallel-shop", synthesiser, parallel });
  }
}

// 3. Loop
export class LoopShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    const budgetSearcher = new BaseAgent({
      name: "budget-search-agent",
      instructions:
        "Search for pet products matching the user's request. " +
        // search_products matches text in names and categories only, so a query like
        // "under $10" finds nothing: the budget is applied here.
        "The search tool cannot filter by price: for a budget, call " +
        "search_products with no query (or only an animal or category), " +
        "compare their prices yourself, and keep the ones within budget. " +
        "If you find a product matching all criteria (including any budget constraint), " +
        "start your response with 'FOUND:' followed by the product details. " +
        "If not found yet, describe what you tried and suggest a refined search. " +
        // Inside a loop the next round gets only "continue", never a reply.
        "Never ask the user a question: no one can answer during this search, " +
        "so decide sensible criteria yourself.",
      model: m,
      gatewayMode: gm,
      tools: this._tools,
      toolExecutor: this._toolExecutor,
      memoryConfig: noMemory(),
      config: new AgentConfig({ logToSession: true }),
    });
    this._agent = new LoopAgent({
      name: "loop-shop",
      agent: budgetSearcher,
      termination: this._termination(),
    });
  }

  _termination(): TerminationConfig {
    return new TerminationConfig({
      type: TerminationType.OUTPUT_MATCH,
      pattern: "FOUND:",
      maxIterations: 5,
    });
  }
}

// 4. Scatter
export class ScatterShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    const analysts = [1, 2, 3].map((i) => {
      const a = makeAnalystAgent(m, gm, this._tools, this._toolExecutor);
      a.name = `analyst-agent-${i}`;
      return a;
    });
    const scatter = new ScatterAgent({
      name: "scatter-inner",
      agents: analysts,
      model: m,
      gatewayMode: gm,
    });
    const coordinator = new BaseAgent({
      name: "scatter-coordinator",
      instructions:
        "You are a task router. " +
        "Read the user's message and conversation history, then output ONE sentence " +
        "that restates the request explicitly for product analysts. " +
        "Rules: " +
        "1. Never greet, never ask questions, never say you need more info. " +
        "2. Always resolve vague words ('those', 'them', 'the first one') to explicit " +
        "   product IDs using conversation history. " +
        "3. If products have prices in the message, include them. " +
        "4. Output exactly one sentence — nothing else.",
      model: m,
      gatewayMode: gm,
      memoryConfig: userMemory(this),
      config: new AgentConfig({ logToSession: false }),
    });
    this._agent = new ScatterCoordinatorAgent({ name: "scatter-shop", coordinator, scatter });
  }
}

// 5. Supervised
export class SupervisedShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    this._agent = new SupervisedSequentialAgent({
      name: "supervised-shop",
      agents: [makeWriterAgent(m, gm)],
      supervisedConfig: this._supervisedConfig(),
    });
  }

  _supervisedConfig(extra: SupervisedConfigInit = {}): SupervisedConfig {
    return new SupervisedConfig({
      qualityThreshold: 0.7,
      maxRetries: 2,
      supervisorModel: this.config.model,
      pipelineContextMaxChars: null,
      ...extra,
    });
  }
}

// 6. Planner
export class PlannerShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    this._agent = new PlannerAgent({
      name: "planner-shop",
      model: m,
      gatewayMode: gm,
      agents: [
        makeSearchAgent(this._tools, this._toolExecutor, m, gm),
        makeRecommendAgent(m, gm),
        makeWriterAgent(m, gm),
      ],
      planningConfig: new PlanningConfig({ maxSteps: 6, enableReplanning: false }),
    });
  }
}

// 7. Debate
export class DebateShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    const side = (name: string, instructions: string): BaseAgent =>
      new BaseAgent({
        name,
        instructions,
        model: m,
        gatewayMode: gm,
        memoryConfig: noMemory(),
        config: new AgentConfig({ logToSession: true }),
      });
    this._agent = new DebateAgent({
      name: "debate-shop",
      model: m,
      gatewayMode: gm,
      // Each side condenses its own argument into bullet points before the judge sees it. The
      // default instead cuts each side to its first 2000 characters, and a live run's judge got
      // 49% of one argument and 58% of the other, missing both conclusions. truncateChars stays at
      // 2000, so a side within it reaches the judge verbatim with no extra call; only a side over
      // it is summarised.
      debateConfig: new DebateConfig({ summariseArguments: true }),
      proAgent: side(
        "pro-premium",
        "You are arguing FOR premium dog food. " +
          "Make a strong case: better nutrition, longer life, fewer vet bills. " +
          "Be persuasive and specific.",
      ),
      conAgent: side(
        "pro-budget",
        "You are arguing FOR budget dog food. " +
          "Make a strong case: meets nutritional standards, costs less, dogs are happy. " +
          "Be persuasive and specific.",
      ),
      judgeAgent: side(
        "food-judge",
        "You are an impartial pet nutrition expert. " +
          "Read both arguments and give the owner a clear, practical recommendation " +
          "that acknowledges their budget and their dog's needs.",
      ),
    });
  }
}

// 8. Reflection
export class ReflectionShop extends BaseWorkflow {
  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    this._agent = new ReflectionAgent({
      name: "reflection-shop",
      agent: makeWriterAgent(m, gm),
      reflectionConfig: this._reflectionConfig(),
    });
  }

  _reflectionConfig(extra: ReflectionConfigInit = {}): ReflectionConfig {
    return new ReflectionConfig({
      maxReflections: 2,
      critiquePrompt:
        "Evaluate this pet product recommendation email. " +
        "Check: is it friendly, specific, includes a product ID, and under 150 words? " +
        "If all criteria are met respond with 'PASS'. " +
        "Otherwise respond with 'NEEDS IMPROVEMENT: ' and the specific issue.",
      reflectionModel: this.config.model,
      ...extra,
    });
  }
}

// 9. Router
export class RouterShop extends BaseWorkflow {
  _specialistAgents: Record<string, BaseAgent> = {};

  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    const search = makeSearchAgent(this._tools, this._toolExecutor, m, gm);
    const cart = makeCartAgent(this._tools, this._toolExecutor, m, gm);
    const support = makeSupportAgent(m, gm);
    for (const specialist of [search, cart, support]) specialist.config.sessionHistoryTurns = 0;

    this._agent = new RouterAgent({
      name: "router-shop",
      model: m,
      gatewayMode: gm,
      routes: [
        new Route({
          agentName: "search-agent",
          description: "search products, browse catalogue, find items by name or category",
        }),
        new Route({
          agentName: "cart-agent",
          description: "add to cart, view cart, checkout, place order",
        }),
        new Route({
          agentName: "support-agent",
          description:
            "pet care advice, nutrition questions, general help, greetings, unclear intent",
        }),
      ],
      fallbackAgentName: "support-agent",
      routerConfig: this._routerConfig(),
      memoryConfig: noMemory(),
      config: new AgentConfig({ logToSession: true }),
    });
    this._specialistAgents = {
      "search-agent": search,
      "cart-agent": cart,
      "support-agent": support,
    };
  }

  _routerConfig(): RouterConfig {
    return new RouterConfig({ routingStrategy: "llm" });
  }

  override async chat(message: string, userId: string, conversationId: string): Promise<string> {
    if (!this._initialized) await this.initialize();

    let sessionId: string | null = null;
    const sc = this.config.enableSession ? this._container?.sessionClient : null;
    if (sc?.isEnabled) {
      try {
        sessionId = await sc.getOrCreateSession(null, userId, conversationId);
      } catch (e) {
        logger.warning("Session init failed: %s", e);
      }
    }

    try {
      const router = this._agent as RouterAgent;
      const llm = (locateContainer() as unknown as { llmClient: never }).llmClient;
      let agentName = await router.route(message, { llmClient: llm });
      if (!agentName) agentName = router.fallbackAgentName || "search-agent";

      const target = Object.hasOwn(this._specialistAgents, agentName)
        ? this._specialistAgents[agentName]
        : undefined;
      if (!target) return `No agent found for route '${agentName}'`;

      logger.info("Router → %s", agentName);
      const response = await (this._runner as AgentRunner).run(target, message, {
        sessionId,
        userId,
        conversationId,
      });
      return `[→ ${agentName}]\n${response.content || ""}`;
    } catch (e) {
      logger.error("Router chat error: %s", e);
      return `Error: ${errorText(e)}`;
    }
  }
}

// 10. Handoff
export class HandoffShop extends BaseWorkflow {
  _executorAgent: BaseAgent | null = null;

  override _buildWorkflow(): void {
    const { model: m, gatewayMode: gm } = this.config;
    this._executorAgent = new BaseAgent({
      name: "handoff-executor",
      instructions:
        "You are a pet shop executor. " +
        "Use the available tools to search products, manage carts, and checkout. " +
        "Return a clear, complete result.",
      model: m,
      gatewayMode: gm,
      tools: this._tools,
      toolExecutor: this._toolExecutor,
      memoryConfig: noMemory(),
    });
    this._agent = new BaseAgent({
      name: "handoff-orchestrator",
      instructions:
        "You are a pet shop orchestrator. " +
        "Understand what the user wants, then hand off to the executor to perform the action. " +
        "After the executor returns, summarise the result clearly for the user.",
      model: m,
      gatewayMode: gm,
      tools: [],
      toolExecutor: this._toolExecutor,
      handoffs: [
        new Handoff({
          targetAgent: "handoff-executor",
          description:
            "Hand off to the executor to search products, add to cart, view cart, or checkout.",
          returnToParent: true,
        }),
      ],
      memoryConfig: userMemory(this),
      config: new AgentConfig({ logToSession: true }),
    });
  }

  override async initialize(): Promise<void> {
    await super.initialize();
    const runner = this._runner as AgentRunner;
    runner.registerAgent(this._agent as BaseAgent);
    runner.registerAgent(this._executorAgent as BaseAgent);
  }
}
