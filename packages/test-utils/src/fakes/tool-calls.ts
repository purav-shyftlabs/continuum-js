import type { AgentResponse, ToolCall } from "../pending.js";

/** A real-shaped ToolCall; `args` are JSON-encoded as the provider would send them. */
export function fakeToolCall(
  name: string,
  args: Record<string, unknown> | string = {},
  id = `call_${name}`,
): ToolCall {
  const json = typeof args === "string" ? args : JSON.stringify(args);
  return { id, type: "function", function: { name, arguments: json } };
}

// shortcut: structural RunState/HandoffResult until 01 lands; import the real types then.
export interface RunStateLike {
  pushAgent(name: string): void;
  handoffChain: Record<string, unknown>[];
}
export interface HandoffResultLike {
  handoffId: string;
  fromAgent: string;
  toAgent: string;
  success: true;
  response: AgentResponse;
}

/**
 * Stub HandoffExecutor (`_StubHandoff`): pushes the target, records the hop with the `reason` and
 * `context` parsed from the tool call (the loop guard reads them), and answers for the target.
 */
export function stubHandoff(target?: string, { usage }: { usage?: unknown } = {}) {
  return {
    async executeHandoff(
      agent: { name: string },
      targetName: string,
      toolCall: ToolCall,
      _messages: unknown,
      _context: unknown,
      runState: RunStateLike,
    ): Promise<HandoffResultLike> {
      const to = target ?? targetName;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.function.arguments) ?? {};
      } catch {}
      runState.pushAgent(to);
      runState.handoffChain.push({
        to_agent: to,
        reason: args.reason ?? "Handoff requested",
        context: args.context ?? null,
      });
      return {
        handoffId: "h",
        fromAgent: agent.name,
        toAgent: to,
        success: true,
        response: { content: "specialist answer", agentName: to, status: "success", usage },
      };
    },
  };
}
