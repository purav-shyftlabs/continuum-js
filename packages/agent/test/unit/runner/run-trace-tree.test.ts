// TS-only: regression for the Langfuse trace tree of a plain run. startTrace runs inside the awaited
// prepareRun, and a context var set there does not flow back to run()/runStream() in JS (it does in
// a Python coroutine), so every span after prepare_messages (turn.N, llm_chat, report_metrics,
// trace_run_end) was dropped. Metrics also reached the raw client positionally, which Langfuse
// rejected (scores) or stored as an unnamed EVENT. Expected tree: Python 2.1.0's live trace.
import { forkTraceContext, observe, TracingManager } from "@shyftlabs/continuum-observability";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentName, llmResponse, makeAgent, makeRunner, runs, words } from "./runner-fakes.js";

type Dict = Record<string, unknown>;
interface Node {
  kind: "SPAN" | "EVENT" | "SCORE";
  body: Dict;
  end?: Dict;
  children: Node[];
}

/** A Langfuse trace client stand-in that records the observation tree it is given. */
function recorder(children: Node[]) {
  const add = (kind: Node["kind"], body: Dict) => {
    const node: Node = { kind, body, children: [] };
    children.push(node);
    return node;
  };
  const child = (body: Dict) => {
    const node = add("SPAN", body);
    // A span's output arrives with end(), as with the Langfuse SDK.
    return {
      ...recorder(node.children),
      end: (b: Dict = {}) => {
        node.end = b;
      },
    };
  };
  return {
    span: child,
    generation: child,
    event: (body: Dict) => void add("EVENT", body),
    score: (body: Dict) => void add("SCORE", body),
    update: () => undefined,
    end: (_b?: Dict) => undefined,
  };
}

const names = (nodes: Node[], kind: Node["kind"]) =>
  nodes.filter((n) => n.kind === kind).map((n) => n.body.name);

/** Run `drive` with the runner-created trace captured by a recorder; returns the root nodes. */
async function traceOf(drive: () => Promise<unknown>): Promise<Node[]> {
  const root: Node[] = [];
  vi.spyOn(TracingManager.prototype, "createTrace").mockImplementation(
    () => ({ id: crypto.randomUUID(), langfuseTrace: recorder(root) }) as never,
  );
  await forkTraceContext(drive);
  return root;
}

// The LLMClient wraps chat/chatStream exactly like this (packages/llm/src/client.ts).
const tracedLlm = (content: string) => ({
  chat: observe({ name: "llm_chat" })(async (..._a: unknown[]) => llmResponse(content)),
  chatStream: observe({ name: "llm_chat_stream", captureOutput: false })(async function* (
    ..._a: unknown[]
  ) {
    yield { content, model: "gpt-4o-mini" };
  }),
  isEnabled: true,
});

function expectMetrics(root: Node[]): void {
  // Every score is a valid Langfuse body and the audit event is named, as in Python.
  for (const s of root.filter((n) => n.kind === "SCORE")) {
    expect(typeof s.body.name).toBe("string");
    expect(typeof s.body.value).toBe("number");
  }
  expect(names(root, "SCORE")).toContain("latency_mean_ms");
  expect(names(root, "EVENT")).toEqual(["metrics_reported"]);
}

afterEach(() => vi.restoreAllMocks());

describe("run trace tree (Python 2.1.0 parity)", () => {
  it("run(): llm_chat nests under turn.1 and the lifecycle spans follow", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, words, async (name, input, reply) => {
        const runner = makeRunner({ llmClient: tracedLlm(reply) as never });
        const root = await traceOf(() => runner.run(makeAgent({ name }), input));
        vi.restoreAllMocks();
        expect(names(root, "SPAN")).toEqual([
          "prepare_messages",
          "turn.1",
          "report_metrics",
          "trace_run_end",
        ]);
        const turn = root.find((n) => n.body.name === "turn.1") as Node;
        expect(names(turn.children, "SPAN")).toEqual(["llm_chat"]);
        expect((turn.children[0] as Node).end?.output).toMatchObject({ content: reply });
        // Span inputs are keyed by Python's parameter names.
        const input0 = (n: string) =>
          Object.keys(root.find((x) => x.body.name === n)?.body.input as Dict);
        expect(input0("prepare_messages")).toEqual([
          "agent",
          "input",
          "context",
          "tool_context_state",
          "tool_executor",
        ]);
        expect(input0("report_metrics")).toEqual(["context", "metrics"]);
        expect(input0("trace_run_end")).toEqual(["agent", "context", "response", "owns_trace"]);
        expectMetrics(root);
      }),
      runs,
    );
  });

  it("runStream(): llm_chat_stream is recorded under the run's trace", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, words, words, async (name, input, reply) => {
        const runner = makeRunner({ llmClient: tracedLlm(reply) as never });
        const root = await traceOf(async () => {
          for await (const _ of runner.runStream(makeAgent({ name }), input)) {
            // drain
          }
        });
        vi.restoreAllMocks();
        expect(names(root, "SPAN")).toEqual([
          "prepare_messages",
          "llm_chat_stream",
          "report_metrics",
          "trace_run_end",
        ]);
        expectMetrics(root);
      }),
      runs,
    );
  });
});
