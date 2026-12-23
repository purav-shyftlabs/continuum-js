// TS-only: human-in-the-loop pause and resume without Temporal. A deferred approval (with
// AgentConfig.interruptOnDefer) ends run() interrupted, its runState survives a JSON round trip, and
// AgentRunner.resume on a fresh runner answers each paused call: approved runs, the rest are denied.
import { functionTool, MCPServerFunction, ToolExecutor } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  type AgentResponse,
  type AgentRunner,
  BaseAgent,
  type ExecutorLLMResponse,
  ToolApprovalDecision,
  type ToolApprovalHandler,
} from "../../../src/index.js";
import { llmResponse, makeRunner, runs, words } from "./runner-fakes.js";

type Dict = Record<string, unknown>;

const ident = fc.stringMatching(/^[a-z][a-z0-9]{0,10}$/);

const callOf = (id: string, name: string, args: Dict): Dict => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

/** An LLM that asks for `calls` on its first call and answers "done" afterwards. */
function scriptedLlm(calls: Dict[]) {
  const seen: Dict[][] = [];
  let n = 0;
  const chat = vi.fn(async (messages: Dict[]): Promise<ExecutorLLMResponse> => {
    seen.push(messages.map((m) => ({ ...m })));
    n += 1;
    if (n === 1) return { ...llmResponse(""), tool_calls: calls } as ExecutorLLMResponse;
    return llmResponse("done");
  });
  return { chat, seen, chatStream: vi.fn(), isEnabled: true };
}

async function setup(handler: ToolApprovalHandler, interruptOnDefer = true) {
  const invoked: Dict[] = [];
  const server = new MCPServerFunction("ops", [
    functionTool(
      (a) => {
        invoked.push(a);
        return JSON.stringify({ sent: a.text });
      },
      {
        name: "send",
        description: "Send a message.",
        schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ),
  ]);
  const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
  await executor.initialize();
  const tools = executor.getToolDefinitions();
  const toolName = String((tools[0] as { function: { name: string } }).function.name);
  const agent = new BaseAgent({
    name: "ops-agent",
    instructions: "Operate.",
    mcpServers: [server],
    toolExecutor: executor,
    tools,
    config: new AgentConfig({
      toolApproval: [toolName],
      approvalHandler: handler,
      interruptOnDefer,
    }),
  });
  return { agent, invoked, toolName };
}

const deferAll: ToolApprovalHandler = async () =>
  new ToolApprovalDecision({ approved: false, deferred: true });

const runnerWith = (llm: ReturnType<typeof scriptedLlm>): AgentRunner =>
  makeRunner({ llmClient: llm as never });

const toolMessages = (msgs: Dict[]): Dict[] => msgs.filter((m) => m.role === "tool");

async function pause(texts: string[]) {
  const s = await setup(deferAll);
  const calls = texts.map((text, i) => callOf(`call_${i}`, s.toolName, { text }));
  const first = await runnerWith(scriptedLlm(calls)).run(s.agent, "go", { userId: "u1" });
  return { ...s, calls, first };
}

describe("approval interrupt and resume", () => {
  it("pauses on a deferral, round-trips as JSON, and runs the tool once approved (fresh runner)", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const { agent, invoked, toolName, first } = await pause([text]);
        expect(first.interrupted).toBe(true);
        expect(first.interruptions).toEqual([{ id: "call_0", toolName, arguments: { text } }]);
        expect(invoked).toEqual([]);
        const state = JSON.parse(JSON.stringify(first.runState)) as Dict;
        expect(state.status).toBe("waiting_for_tool");
        expect(state.current_agent).toBe("ops-agent");
        expect(state.user_id).toBe("u1");

        const llm = scriptedLlm([]);
        llm.chat.mockImplementation(async (messages: Dict[]) => {
          llm.seen.push(messages.map((m) => ({ ...m })));
          return llmResponse("done");
        });
        const resumed: AgentResponse = await runnerWith(llm).resume(agent, state, {
          call_0: { approved: true },
        });
        expect(resumed.interrupted).toBe(false);
        expect(resumed.content).toBe("done");
        expect(invoked).toEqual([{ text }]);
        const tools = toolMessages(llm.seen[0] as Dict[]);
        expect(tools).toHaveLength(1);
        expect(tools[0]?.tool_call_id).toBe("call_0");
        expect(JSON.parse(String(tools[0]?.content))).toEqual({ sent: text });
        // Exactly one assistant tool_calls message: the resumed run continues, it does not replay.
        const asks = (llm.seen[0] as Dict[]).filter((m) => m.role === "assistant" && m.tool_calls);
        expect(asks).toHaveLength(1);
        expect(resumed.turnCount).toBe(2);
      }),
      { numRuns: 5 },
    );
  });

  it("a denial never runs the tool and tells the model why", async () => {
    await fc.assert(
      fc.asyncProperty(words, words, async (text, reason) => {
        const { agent, invoked, first } = await pause([text]);
        const llm = scriptedLlm([]);
        llm.chat.mockImplementation(async (messages: Dict[]) => {
          llm.seen.push(messages.map((m) => ({ ...m })));
          return llmResponse("ok");
        });
        await runnerWith(llm).resume(agent, first.runState as Dict, {
          call_0: { approved: false, reason },
        });
        expect(invoked).toEqual([]);
        const content = String(toolMessages(llm.seen[0] as Dict[])[0]?.content);
        expect(content).toContain("APPROVAL DENIED");
        expect(content).toContain(reason);
      }),
      { numRuns: 5 },
    );
  });

  it("multiple pending calls: only explicitly approved ones run; missing or malformed deny", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(ident, { minLength: 3, maxLength: 3 }), async (texts) => {
        const { agent, invoked, first } = await pause(texts);
        expect(first.interruptions.map((p) => p.id)).toEqual(["call_0", "call_1", "call_2"]);
        const llm = scriptedLlm([]);
        llm.chat.mockImplementation(async (messages: Dict[]) => {
          llm.seen.push(messages.map((m) => ({ ...m })));
          return llmResponse("ok");
        });
        await runnerWith(llm).resume(agent, first.runState as Dict, {
          call_0: { approved: true },
          call_1: { approved: "yes" } as never,
        });
        expect(invoked).toEqual([{ text: texts[0] }]);
        const tools = toolMessages(llm.seen[0] as Dict[]);
        expect(tools.map((m) => m.tool_call_id)).toEqual(["call_0", "call_1", "call_2"]);
        expect(String(tools[1]?.content)).toContain("APPROVAL DENIED");
        expect(String(tools[2]?.content)).toContain("APPROVAL DENIED");
      }),
      { numRuns: 5 },
    );
  });

  it("rejects a state that is not paused or belongs to another agent", async () => {
    const { agent, first } = await pause(["x"]);
    const state = first.runState as Dict;
    const runner = makeRunner();
    await expect(runner.resume(agent, { ...state, status: "completed" }, {})).rejects.toThrow(
      /not paused/,
    );
    const other = new BaseAgent({ name: "other", instructions: "x" });
    await expect(runner.resume(other, state, {})).rejects.toThrow(/paused in agent/);
    await expect(runner.resume(agent, null as never, {})).rejects.toThrow(/plain object/);
  });

  it("without interruptOnDefer nothing changes: the model is told the call is pending", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const s = await setup(deferAll, false);
        const llm = scriptedLlm([callOf("call_0", s.toolName, { text })]);
        const resp = await runnerWith(llm).run(s.agent, "go");
        expect(resp.interrupted).toBe(false);
        expect(resp.runState).toBeNull();
        expect(resp.content).toBe("done");
        expect(s.invoked).toEqual([]);
        expect(toolMessages(llm.seen[1] as Dict[])).toHaveLength(1);
      }),
      runs,
    );
  });
});
