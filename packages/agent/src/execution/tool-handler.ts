// Port of continuum/agent/execution/tool_handler.py: a thin delegate to ToolService.
import type { ToolCallInput } from "@shyftlabs/continuum-llm";
import type { BaseAgent } from "../base.js";
import type { IToolHandler } from "../interfaces/handler-interface.js";
import type { ToolService } from "../services/tool-service.js";
import type { RunContext } from "../types/run-context.js";
import { ToolExecutionSummary } from "../types/tool-summary.js";

type Dict = Record<string, unknown>;

/** Handler for tool execution; delegates to ToolService. */
export class ToolHandler implements IToolHandler {
  private readonly _toolService: ToolService | null;

  constructor(toolService: ToolService | null = null) {
    this._toolService = toolService;
  }

  private service(): ToolService {
    if (!this._toolService) throw new Error("ToolService not provided to ToolHandler");
    return this._toolService;
  }

  /** Execute a single tool call. */
  async executeToolCall(
    agent: BaseAgent,
    toolCall: ToolCallInput,
    context: RunContext,
  ): Promise<[Dict, Dict]> {
    return (await this.service().executeToolCall(agent, toolCall, context)) as [Dict, Dict];
  }

  /** Execute multiple tool calls (a summary is created when none is given). */
  async executeToolsBatch(
    agent: BaseAgent,
    toolCalls: ToolCallInput[],
    context: RunContext,
    toolSummary: ToolExecutionSummary | null = null,
  ): Promise<Dict[]> {
    const service = this.service();
    return service.executeToolsBatch(
      agent,
      toolCalls,
      context,
      toolSummary ?? new ToolExecutionSummary(),
    );
  }
}
