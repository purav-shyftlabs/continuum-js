// Ported from playground/gateway-multi-agent-shop/workflows.py: the two coordinator agents that
// wrap a ParallelAgent / ScatterAgent (sections 2 and 4).
import {
  AgentResponse,
  type AgentRunner,
  BaseAgent,
  type BaseAgentInit,
  createRunContext,
  ResponseStatus,
  type RunContext,
} from "@shyftlabs/continuum-agent";
import type {
  ParallelAgent,
  ScatterAgent,
  WorkflowRunner,
} from "@shyftlabs/continuum-agent/workflow";
import { getLogger, locateContainer, settings } from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";

const logger = getLogger("workflows");

type Dict = Record<string, unknown>;
type ChatClient = {
  chat(messages: Dict[], options: Dict): Promise<{ content?: string | null }>;
};

export interface ParallelCoordinatorInit extends BaseAgentInit {
  synthesiser?: BaseAgent | null;
  parallel?: ParallelAgent | null;
}

/** Runs the parallel searchers, then a synthesiser over their merged results. */
export class ParallelCoordinatorAgent extends BaseAgent {
  synthesiser: BaseAgent | null;
  parallel: ParallelAgent | null;

  constructor(init: ParallelCoordinatorInit) {
    super(init);
    this.synthesiser = init.synthesiser ?? null;
    this.parallel = init.parallel ?? null;
  }

  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    _llmClient: unknown = null,
  ): Promise<AgentResponse> {
    context.suppressSessionLog = true;
    const parallelCtx = createRunContext({
      userId: context.userId,
      conversationId: context.conversationId,
    });
    const parallelResult = await (this.parallel as ParallelAgent).execute(
      inputText,
      runner,
      parallelCtx,
    );

    const synthesisInput =
      `User asked: ${inputText}\n\n` +
      `Search results:\n${parallelResult.content}\n\n` +
      "Write a clear, concise response grouped by animal type.";
    const final = await runner.run(this.synthesiser as BaseAgent, synthesisInput, { context });

    if (context.sessionId) {
      await runner.saveTurn(context.sessionId, inputText, final.content || "", { agent: null });
    }

    return new AgentResponse({
      content: final.content,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: parallelResult.usage.add(final.usage),
    });
  }
}

export interface ScatterCoordinatorInit extends BaseAgentInit {
  coordinator?: BaseAgent | null;
  scatter?: ScatterAgent | null;
}

function routerPrompt(nAgents: number): string {
  return (
    `You are a task router for a pet shop analyst system with ${nAgents} analyst agents.\n` +
    "Read the conversation history and the user's message.\n" +
    "Output a JSON object with two keys:\n" +
    '  "task": one sentence summarising what the user wants to compare\n' +
    `  "slices": array of exactly ${nAgents} strings, ONE PER PRODUCT — not one per analytical dimension\n` +
    "Each slice: 'Fetch and assess [product name] ([price]) for value, quality, and suitability.'\n" +
    "Resolve vague words ('those', 'them', 'the first one') to explicit product IDs using history.\n" +
    "Output ONLY valid JSON — no markdown, no extra text.\n" +
    "Example for 3 products:\n" +
    '{"task": "Compare dog food p1 ($29.99), cat food p2 ($18.99), dog toy p5 ($6.99) for value.",\n' +
    ' "slices": [\n' +
    '   "Fetch and assess dog food p1 ($29.99) for value, quality, and suitability.",\n' +
    '   "Fetch and assess cat food p2 ($18.99) for value, quality, and suitability.",\n' +
    '   "Fetch and assess dog toy p5 ($6.99) for value, quality, and suitability."\n' +
    " ]}"
  );
}

/** Rewrites the request into one slice per product with an LLM call, then scatters the slices. */
export class ScatterCoordinatorAgent extends BaseAgent {
  coordinator: BaseAgent | null;
  scatter: ScatterAgent | null;

  constructor(init: ScatterCoordinatorInit) {
    super(init);
    this.coordinator = init.coordinator ?? null;
    this.scatter = init.scatter ?? null;
  }

  async execute(
    inputText: string,
    runner: WorkflowRunner,
    context: RunContext,
    llmClient: unknown = null,
  ): Promise<AgentResponse> {
    let llm = llmClient as ChatClient | null;
    if (llm === null) {
      try {
        llm = (locateContainer() as unknown as { llmClient: ChatClient }).llmClient;
      } catch {
        llm = null;
      }
    }
    const scatter = this.scatter as ScatterAgent;
    let resolvedTask = inputText;
    let inputSlices: string[] | null = null;

    if (llm) {
      try {
        let historyMsgs: Dict[] = [];
        const service = (runner as unknown as AgentRunner)._sessionService;
        if (context.sessionId && service) {
          historyMsgs = (await service.getConversationHistory(context.sessionId, 6)) ?? [];
        }
        const messages = [
          { role: "system", content: routerPrompt(scatter.agents.length) },
          ...historyMsgs,
          { role: "user", content: inputText },
        ];
        const model = this.coordinator?.model || settings.defaultLlmModel;
        const response = await llm.chat(messages, {
          config: new LLMConfig({ model, maxTokens: 800 }),
          autoSession: false,
        });
        let content = (response.content || "").trim();
        if (content.startsWith("```")) {
          content = content.split("```")[1] ?? "";
          if (content.startsWith("json")) content = content.slice(4);
          content = content.trim();
        }
        const parsed = JSON.parse(content) as Dict;
        resolvedTask = (parsed.task as string | undefined) ?? inputText;
        inputSlices = (parsed.slices as string[] | undefined) ?? null;
        logger.info("ScatterCoordinator task: %r", resolvedTask);
        logger.info("ScatterCoordinator slices: %r", inputSlices);
      } catch (e) {
        logger.warning("ScatterCoordinator routing failed (%s), using raw input", e);
      }
    }

    const origSlices = scatter.inputSlices;
    if (inputSlices?.length) scatter.inputSlices = inputSlices;
    let scatterResult: AgentResponse;
    try {
      const scatterCtx = createRunContext({
        userId: context.userId,
        conversationId: context.conversationId,
      });
      scatterResult = await scatter.execute(resolvedTask, runner, scatterCtx);
    } finally {
      scatter.inputSlices = origSlices;
    }

    if (context.sessionId) {
      await runner.saveTurn(context.sessionId, inputText, scatterResult.content || "", {
        agent: null,
      });
    }

    return new AgentResponse({
      content: scatterResult.content,
      agentName: this.name,
      status: ResponseStatus.SUCCESS,
      usage: scatterResult.usage,
    });
  }
}
