// Ported from tests/unit/agent/test_runner_workflow_dispatch.py @ continuum 2.1.0 (fa2f7de)
// runner.run() dispatches workflow agents (orchestration in execute()) to execute() instead of
// flattening them into the conversation loop; ids are validated and an open circuit short-circuits.
// runStream runs a workflow agent to completion and surfaces it through the event contract.
// A ReflectionAgent wrapping a workflow runs the inner workflow's execute() (not flattened).
import { type IContainer, setContainerLocator } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { RunFinalizer } from "../../../src/execution/run-finalizer.js";
import {
  AgentResponse,
  BaseAgent,
  CircuitBreakerOpen,
  createRunContext,
  EventType,
  type Executor,
  ResponseStatus,
} from "../../../src/index.js";
import { ReflectionAgent } from "../../../src/workflow/index.js";
import {
  cleanId,
  makeRunner,
  runStateFor,
  runs,
  stubPrepare,
  words,
  workflowAgent,
} from "./runner-fakes.js";

describe("TestRunDispatchesWorkflowAgents", () => {
  it("test_execute_is_dispatched_and_response_returned", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const runner = makeRunner();
        const chat = (runner.llmClient as unknown as { chat: ReturnType<typeof vi.fn> }).chat;
        const wf = workflowAgent();
        const response = await runner.run(wf, text);
        expect(wf.executeCalls).toHaveLength(1);
        const call = wf.executeCalls[0];
        expect(call?.input).toBe(text);
        expect(call?.runner).toBe(runner);
        expect(call?.context).not.toBeNull();
        expect(response.content).toBe(`ORCHESTRATED:${text}`);
        // The plain conversation loop must never fire for a workflow agent.
        expect(chat).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_message_list_input_collapsed_to_last_user_text", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(words, { minLength: 1, maxLength: 4 }),
        words,
        async (prior, last) => {
          const wf = workflowAgent();
          const messages = prior.flatMap((t) => [
            { role: "user", content: t },
            { role: "assistant", content: "reply" },
          ]);
          await makeRunner().run(wf, [...messages, { role: "user", content: last }]);
          expect(wf.executeCalls[0]?.input).toBe(last.trim());
        },
      ),
      runs,
    );
  });

  it("test_caller_context_is_passed_through", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, cleanId, async (sid, uid) => {
        const wf = workflowAgent();
        const ctx = createRunContext({ sessionId: sid, userId: uid });
        await makeRunner().run(wf, "hi", { context: ctx });
        expect(wf.executeCalls[0]?.context).toBe(ctx);
      }),
      runs,
    );
  });

  it("test_scope_ids_are_validated", async () => {
    await fc.assert(
      fc.asyncProperty(cleanId, cleanId, async (a, b) => {
        const wf = workflowAgent();
        // Colons are rejected: they are Redis key delimiters.
        const response = await makeRunner().run(wf, "hi", { userId: `${a}:${b}` });
        expect(response.status).toBe(ResponseStatus.ERROR);
        expect(wf.executeCalls).toHaveLength(0);
      }),
      runs,
    );
  });

  it("test_circuit_breaker_open_short_circuits", async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: 0.1, max: 600, noNaN: true }), async (remaining) => {
        const runner = makeRunner();
        runner._circuitBreaker.check = () => {
          throw new CircuitBreakerOpen(remaining);
        };
        const wf = workflowAgent();
        const response = await runner.run(wf, "hi");
        expect(response.status).toBe(ResponseStatus.ERROR);
        expect(wf.executeCalls).toHaveLength(0);
        // The remaining cooldown is exposed structurally for cooldown-aware retry.
        expect(response.runArtifacts?.retry_after_s).toBe(remaining);
      }),
      runs,
    );
  });

  it("test_plain_agent_still_uses_conversation_loop", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (content) => {
        const runner = makeRunner();
        const executeLoop = vi.fn(
          async () =>
            new AgentResponse({
              content,
              agentName: "plain-agent",
              status: ResponseStatus.SUCCESS,
            }),
        );
        runner._executor = { executeLoop } as unknown as Executor;
        runner._finalizer = {
          finalize: vi.fn(async () => undefined),
          handleError: vi.fn(async () => undefined),
        } as unknown as RunFinalizer;
        stubPrepare(runner, createRunContext(), runStateFor("plain-agent"));
        const agent = new BaseAgent({ name: "plain-agent", instructions: "test" });
        const response = await runner.run(agent, "hi");
        expect(executeLoop).toHaveBeenCalledOnce();
        expect(response.content).toBe(content);
      }),
      runs,
    );
  });
});

describe("TestNestedWorkflowNotFlattened", () => {
  it("test_reflection_agent_runs_inner_workflow_execute", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const chat = vi.fn(async () => ({ content: "PASS", model: "test-model" }));
        const runner = makeRunner();
        // The critique falls back to the container's LLM client, as Python's get_container().
        setContainerLocator(() => ({ llmClient: { chat } }) as unknown as IContainer);
        try {
          const inner = workflowAgent("planner");
          const reflector = new ReflectionAgent({ name: "reflector", agent: inner });
          const result = await runner.run(reflector, text);
          // Flattened, the inner workflow would be one bare LLM call and execute() would never run.
          expect(inner.executeCalls).toHaveLength(1);
          expect(inner.executeCalls[0]?.input).toBe(text);
          expect(result.content).toBe(`ORCHESTRATED:${text}`);
        } finally {
          setContainerLocator(null);
        }
      }),
      runs,
    );
  });
});

describe("TestRunStreamWorkflowFallback", () => {
  it("test_run_stream_runs_workflow_and_emits_events", async () => {
    await fc.assert(
      fc.asyncProperty(words, async (text) => {
        const runner = makeRunner();
        const wf = workflowAgent();
        const events = [];
        for await (const e of runner.runStream(wf, text)) events.push(e);

        // The workflow's execute() actually ran (not flattened, not an error).
        expect(wf.executeCalls.map((c) => c.input)).toEqual([text]);
        const types = events.map((e) => e.type);
        // The full streaming event contract (spec 01 §3.7).
        expect(types).toEqual([
          EventType.RUN_START,
          EventType.AGENT_START,
          EventType.CONTENT_DELTA,
          EventType.CONTENT_COMPLETE,
          EventType.AGENT_END,
          EventType.RUN_END,
        ]);
        const complete = events.find((e) => e.type === EventType.CONTENT_COMPLETE);
        expect(complete?.data.content).toBe(`ORCHESTRATED:${text}`);
        expect(events.at(-1)?.data).toEqual({ content: `ORCHESTRATED:${text}`, turn_count: 0 });
        expect(events[0]?.data).toEqual({ input: text });
      }),
      runs,
    );
  });
});
