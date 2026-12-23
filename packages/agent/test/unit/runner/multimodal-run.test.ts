// TS-only: content parts through AgentRunner. A bare part list runs as one user message and reaches
// the LLM unchanged (run and runStream); a malformed one rejects before any LLM call (runStream on
// the first pull); parts survive a pause -> JSON -> resume round trip; and the session JSON (the
// Redis form) round-trips parts while string messages keep their exact Python shape.
import { PyDateTime, pyJsonDumps, pyJsonLoads } from "@shyftlabs/continuum-core";
import { ChatMessage, InvalidContentPartError } from "@shyftlabs/continuum-llm";
import { SessionMessage } from "@shyftlabs/continuum-session";
import { functionTool, MCPServerFunction, ToolExecutor } from "@shyftlabs/continuum-tools";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentConfig,
  BaseAgent,
  EventType,
  type ExecutorLLMResponse,
  ToolApprovalDecision,
} from "../../../src/index.js";
import { llmResponse, makeAgent, makeRunner } from "./runner-fakes.js";
import { collect, scriptedStream } from "./stream-fakes.js";

type Dict = Record<string, unknown>;
const b64 = fc.base64String({ minLength: 12, maxLength: 64 });
const word = fc.stringMatching(/^[a-z][a-z ]{0,19}$/);
const parts = fc.tuple(word, b64).map(([text, data]) => [
  { type: "text", text },
  { type: "image", data, media_type: "image/png" },
  { type: "file", data, media_type: "application/pdf", filename: "a.pdf" },
]);

function recordingLlm(reply = "ok") {
  const seen: Dict[][] = [];
  const chat = vi.fn(async (messages: Dict[]) => {
    seen.push(structuredClone(messages));
    return llmResponse(reply);
  });
  return { chat, seen, chatStream: vi.fn(), isEnabled: true };
}

const userOf = (msgs: Dict[] | undefined): Dict | undefined =>
  msgs?.filter((m) => m.role === "user").at(-1);

describe("run / runStream with content parts", () => {
  it("run: a bare part list reaches the LLM as one user message, unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(parts, async (p) => {
        const llm = recordingLlm();
        const resp = await makeRunner({ llmClient: llm as never }).run(makeAgent(), p);
        expect(resp.content).toBe("ok");
        expect(userOf(llm.seen[0])?.content).toEqual(p);
      }),
      { numRuns: 5 },
    );
  });

  it("run: a malformed part list rejects with InvalidContentPartError, no LLM call", async () => {
    for (const bad of [
      [{ type: "image", url: "javascript:alert(1)" }],
      [{ type: "text", text: "a" }, null],
      [{ role: "assistant", content: [{ type: "image", data: "AAAA", media_type: "image/png" }] }],
    ]) {
      const llm = recordingLlm();
      const pending = makeRunner({ llmClient: llm as never }).run(makeAgent(), bad);
      await expect(pending).rejects.toBeInstanceOf(InvalidContentPartError);
      expect(llm.chat).not.toHaveBeenCalled();
    }
  });

  it("runStream: parts reach chatStream; a malformed list throws on the first pull, not the call", async () => {
    await fc.assert(
      fc.asyncProperty(parts, async (p) => {
        const chatStream = scriptedStream([{ content: "hi" }]);
        const runner = makeRunner({ llmClient: { chat: vi.fn(), chatStream } as never });
        const events = await collect(runner.runStream(makeAgent(), p));
        expect(events.some((e) => e.type === EventType.CONTENT_COMPLETE)).toBe(true);
        expect(userOf(chatStream.mock.calls[0]?.[0] as Dict[])?.content).toEqual(p);
      }),
      { numRuns: 3 },
    );
    const chatStream = scriptedStream([{ content: "hi" }]);
    const runner = makeRunner({ llmClient: { chat: vi.fn(), chatStream } as never });
    const stream = runner.runStream(makeAgent(), [{ type: "image", url: "file:///etc/passwd" }]);
    await expect(stream.next()).rejects.toBeInstanceOf(InvalidContentPartError);
    expect(chatStream).not.toHaveBeenCalled();
  });
});

describe("pause -> JSON -> resume with content parts", () => {
  it("the user message's parts come back unchanged in shape", async () => {
    await fc.assert(
      fc.asyncProperty(parts, async (p) => {
        const server = new MCPServerFunction("ops", [
          functionTool(() => JSON.stringify({ sent: true }), {
            name: "send",
            description: "Send.",
            schema: { type: "object", properties: {} },
          }),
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
            approvalHandler: async () =>
              new ToolApprovalDecision({ approved: false, deferred: true }),
            interruptOnDefer: true,
          }),
        });
        const call = {
          id: "call_0",
          type: "function",
          function: { name: toolName, arguments: "{}" },
        };
        const first = await makeRunner({
          llmClient: {
            chat: vi.fn(
              async () => ({ ...llmResponse(""), tool_calls: [call] }) as ExecutorLLMResponse,
            ),
            chatStream: vi.fn(),
          } as never,
        }).run(agent, p);
        expect(first.interrupted).toBe(true);
        const state = JSON.parse(JSON.stringify(first.runState)) as Dict;
        expect(userOf(state.messages as Dict[])?.content).toEqual(p);

        const llm = recordingLlm("done");
        const resumed = await makeRunner({ llmClient: llm as never }).resume(agent, state, {
          call_0: { approved: true },
        });
        expect(resumed.content).toBe("done");
        expect(userOf(llm.seen[0])?.content).toEqual(p);
      }),
      { numRuns: 3 },
    );
  });
});

describe("session JSON (the Redis form)", () => {
  it("a part-list message round-trips; a string message keeps exactly role + content", () => {
    fc.assert(
      fc.property(parts, fc.string(), (p, s) => {
        const encode = (content: unknown) =>
          pyJsonDumps(
            new SessionMessage({
              message: ChatMessage.parse({ role: "user", content }),
              timestamp: PyDateTime.now(),
            }).toDict(),
          );
        const back = SessionMessage.fromDict(pyJsonLoads(encode(p)) as Dict).message;
        expect(back.content).toEqual(p);
        const stored = pyJsonLoads(encode(s)) as { message: Dict };
        expect(stored.message).toEqual({ role: "user", content: s });
        expect(Object.keys(stored.message)).toEqual(["role", "content"]);
      }),
    );
  });
});
