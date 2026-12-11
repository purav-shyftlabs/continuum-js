// TS-only: the non-streaming model_tier path of AgentRunner.run (a RouterAgent with
// routing_strategy "model_tier"): the routed answer comes back with its routing artifact, the run
// priority follows the tier, and the completion config carries the Smart Gateway metadata only when
// SMART_GATEWAY_URL is set. Answers and gateway URLs are generated.
import { pyStrip, settings } from "@shyftlabs/continuum-core";
import { ContextWindowManager } from "@shyftlabs/continuum-llm";
import { clearTraceContext } from "@shyftlabs/continuum-observability";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BaseAgent,
  createRunContext,
  RouterAgent,
  RouterConfig,
  type RunContext,
} from "../../../src/index.js";
import { parseProductTier, tierDispatchPriority } from "../../../src/smart-layer/index.js";
import { makeRunner, runs } from "./runner-fakes.js";

// A run counts tokens; the first count parses a BPE rank table (about 2 s, over 30 s on a loaded
// runtime). Pay that one-time setup cost here, not inside the first property test.
beforeAll(
  () =>
    void new ContextWindowManager().countTokens(
      [{ role: "user", content: "warm" }],
      routerAgent().model,
    ),
  120_000,
);

type Dict = Record<string, unknown>;

function routerAgent(): BaseAgent {
  return new RouterAgent({
    name: "router",
    instructions: "Answer briefly.",
    routerConfig: new RouterConfig({ routingStrategy: "model_tier" }),
  });
}

const answer = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 .,]{0,40}$/);

async function runTier(content: string, context: RunContext) {
  const configs: Dict[] = [];
  const llm = {
    chat: vi.fn(async () => ({ content: '{"tier": "balanced"}', tool_calls: null, model: "m" })),
    chatStream: vi.fn(async function* (_m: unknown, o: { config: Dict }) {
      configs.push(o.config);
      for (const part of content.match(/.{1,5}/gs) ?? []) yield { content: part };
    }),
  };
  const runner = makeRunner({ llmClient: llm as never });
  vi.spyOn(runner._finalizer, "finalize").mockImplementation(async () => undefined);
  const response = await runner.run(routerAgent(), "what is 2+2?", { context });
  return { response, configs };
}

describe("AgentRunner.run model_tier path (TS-only)", () => {
  // finalize/handleError are mocked, so the run's endTrace never clears the trace context it set;
  // where an awaited enterWith reaches the caller (Node 22, as in Python) the next test would reuse it.
  beforeEach(() => clearTraceContext());

  it("returns the routed answer, its routing artifact and the tier priority", async () => {
    overrideSettings({ smartLayerEnabled: true, smartGatewayUrl: "" });
    await fc.assert(
      fc.asyncProperty(answer, async (content) => {
        const ctx = createRunContext();
        const { response, configs } = await runTier(content, ctx);
        expect(response.content).toBe(pyStrip(content));
        const routing = response.runArtifacts?.routing as Dict;
        const tier = parseProductTier(routing.tier);
        expect(tier).not.toBeNull();
        expect(ctx.priority).toBe(tierDispatchPriority(tier as NonNullable<typeof tier>));
        expect(routing.done).toBe(true);
        // No Smart Gateway configured: no gateway metadata on the completion call.
        expect((configs[0]?.extraBody as Dict | null)?.metadata).toBeUndefined();
      }),
      runs,
    );
  });

  it("adds the Smart Gateway metadata when SMART_GATEWAY_URL is set", async () => {
    overrideSettings({ smartLayerEnabled: true, smartGatewayUrl: "" }); // restored after the test
    await fc.assert(
      fc.asyncProperty(answer, fc.webUrl(), async (content, url) => {
        Object.assign(settings, { smartGatewayUrl: url });
        const ctx = createRunContext({ traceId: "trace-x" });
        const { configs } = await runTier(content, ctx);
        const metadata = (configs[0]?.extraBody as Dict | undefined)?.metadata;
        expect(metadata).toEqual({ session_id: ctx.runId, trace_id: "trace-x" });
      }),
      runs,
    );
  });

  it("records a classifier/completion failure twice, as Python does", async () => {
    // PARITY(py-2.1.0): the model_tier except clause re-raises inside the outer try, so the outer
    // handler records the failure and runs handle_error a second time.
    overrideSettings({ smartLayerEnabled: true, smartGatewayUrl: "" });
    await fc.assert(
      fc.asyncProperty(answer, async (message) => {
        const llm = {
          chat: vi.fn(async () => {
            throw new Error(message);
          }),
          chatStream: vi.fn(async function* () {
            yield* [];
            throw new Error(message);
          }),
        };
        const runner = makeRunner({ llmClient: llm as never });
        const handleError = vi
          .spyOn(runner._finalizer, "handleError")
          .mockImplementation(async () => undefined);
        const recordFailure = vi.spyOn(runner._circuitBreaker, "recordFailure");
        await expect(runner.run(routerAgent(), "hi")).rejects.toThrow();
        expect(recordFailure).toHaveBeenCalledTimes(2);
        expect(handleError).toHaveBeenCalledTimes(2);
      }),
      runs,
    );
  });
});
