// TS-only: the step order of LLMClient.chat() (spec 03 §3.2, 15 steps) and chatStream(), recorded
// with spies on every seam, plus the session load/save contract of steps 2 and 15.
import { PolicyDecision, type PolicyStore } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { internals, LLMClient } from "../../src/client.js";
import { LLMConfig } from "../../src/config.js";
import type { ProgressiveContextManager } from "../../src/context-management.js";
import { CompressionResult } from "../../src/context-management-types.js";
import { PriorityDispatcher } from "../../src/dispatcher.js";
import { ENVELOPE_OPEN } from "../../src/untrusted-content.js";
import { fakeProvider, fakeSessionClient, makeResponse, useSessionClient } from "./client-fakes.js";

const result = (n: number) =>
  new CompressionResult({
    originalTokenCount: n,
    compressedTokenCount: n,
    messagesBefore: n,
    messagesAfter: n,
    wasCompressed: false,
    strategyUsed: "none",
    compressionRatio: 1,
    latencyMs: 0,
  });

/** Wire every seam to append its step name to `steps`; returns the doubles. */
function instrument(client: LLMClient, steps: string[], history: unknown[] = []) {
  overrideSettings({ headroomEnabled: true, untrustedToolContentHardening: true });
  const session = fakeSessionClient(history);
  session.getConversationHistory.mockImplementation(async () => {
    steps.push("session.load");
    return history;
  });
  session.addMessage.mockImplementation(async () => {
    steps.push("session.save");
  });
  useSessionClient(session);
  vi.spyOn(internals, "getHeadroomCompressor").mockResolvedValue({
    apply: async (m) => {
      steps.push("headroom");
      return m;
    },
  });
  const manager = {
    config: { enabled: true },
    compressIfNeeded: async (m: Record<string, unknown>[]) => {
      steps.push("compress");
      return [m, result(m.length)];
    },
  } as unknown as ProgressiveContextManager;
  vi.spyOn(internals, "getProgressiveContextManager").mockReturnValue(manager);
  const provider = fakeProvider(makeResponse({ content: '{"a": 1}' }));
  provider.acomplete.mockImplementation(async (messages) => {
    steps.push("provider.acomplete");
    // Step 4 ran before the call: the tool output reaches the provider fenced.
    if (messages.some((m) => String(m.content).startsWith(ENVELOPE_OPEN))) steps.push("hardened");
    return makeResponse({ content: '{"a": 1}' });
  });
  provider.astream.mockImplementation(async function* () {
    steps.push("provider.astream");
    yield* [];
  });
  vi.spyOn(internals, "getProvider").mockImplementation(() => {
    steps.push("getProvider");
    return provider;
  });
  const spy = (
    name:
      | "applyJsonModeCompat"
      | "logJsonModeStatus"
      | "logSchemaEnforcement"
      | "validateJsonResponse",
    label: string,
  ) => {
    const original = client[name].bind(client) as (...a: unknown[]) => unknown;
    vi.spyOn(client, name).mockImplementation(((...a: unknown[]) => {
      steps.push(label);
      return original(...a);
    }) as never);
  };
  spy("applyJsonModeCompat", "jsonCompat");
  spy("logJsonModeStatus", "jsonStatus");
  spy("logSchemaEnforcement", "schemaLog");
  spy("validateJsonResponse", "validateJson");
  const check = vi.fn(() => {
    steps.push("policy");
    return new PolicyDecision({ allowed: true });
  });
  return { provider, session, policyStore: { check } as unknown as PolicyStore };
}

const messages = [
  { role: "user", content: "hi" },
  { role: "tool", content: "tool output", tool_call_id: "c1" },
];

describe("LLMClient.chat pipeline order", () => {
  it("runs the 15 steps in Python's order", async () => {
    const client = new LLMClient({
      config: new LLMConfig({ model: "gpt-4o", rateLimitRpm: 600, jsonMode: true }),
      enableLangfuse: false,
      dispatcher: new PriorityDispatcher(2),
    });
    const steps: string[] = [];
    const { policyStore } = instrument(client, steps, [{ role: "user", content: "earlier" }]);
    const limiter = client.rateLimiter as NonNullable<typeof client.rateLimiter>;
    const acquire = limiter.acquire.bind(limiter);
    vi.spyOn(limiter, "acquire").mockImplementation(() => {
      steps.push("rateLimiter");
      return acquire();
    });
    const dispatcher = (client as unknown as { dispatcher: PriorityDispatcher }).dispatcher;
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    vi.spyOn(dispatcher, "dispatch").mockImplementation((fn, priority) => {
      steps.push("dispatch");
      return dispatch(fn, priority);
    });
    await client.chat(messages, { sessionId: "s1", policyStore, policySubject: "agent" });
    await dispatcher.stop();
    expect(steps).toEqual([
      "session.load",
      "headroom",
      "compress",
      "jsonCompat",
      "jsonStatus",
      "policy",
      "rateLimiter",
      "getProvider",
      "schemaLog",
      "dispatch",
      "provider.acomplete",
      "hardened",
      "validateJson",
      "session.save", // the user message
      "session.save", // the assistant answer
    ]);
  });

  it("chatStream skips session, rate limiter, deadline and dispatcher", async () => {
    const client = new LLMClient({
      config: new LLMConfig({ model: "gpt-4o", rateLimitRpm: 600 }),
      enableLangfuse: false,
    });
    const steps: string[] = [];
    const { policyStore } = instrument(client, steps);
    for await (const _ of client.chatStream(messages, { policyStore, policySubject: "agent" })) {
      // drained
    }
    expect(steps).toEqual([
      "headroom",
      "compress",
      "jsonCompat",
      "policy",
      "getProvider",
      "schemaLog",
      "provider.astream",
    ]);
  });

  it("loads history first and saves only truthy user messages plus the answer", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            role: fc.constantFrom("user", "assistant", "system"),
            content: fc.string({ maxLength: 5 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.array(fc.record({ role: fc.constant("user"), content: fc.string({ maxLength: 5 }) }), {
          maxLength: 3,
        }),
        fc.option(fc.string({ maxLength: 5 })),
        async (newMessages, history, answer) => {
          const client = new LLMClient({ enableLangfuse: false });
          const steps: string[] = [];
          const { provider, session } = instrument(client, steps, history);
          overrideSettings({ untrustedToolContentHardening: false });
          provider.acomplete.mockResolvedValue(makeResponse({ content: answer }));
          await client.chat(newMessages, { sessionId: "sess" });
          expect(provider.acomplete.mock.calls[0]?.[0]).toEqual([...history, ...newMessages]);
          const saved = session.addMessage.mock.calls.map((c) => [c[1], c[2]]);
          const users = newMessages.filter((m) => m.role === "user" && m.content);
          expect(saved.slice(0, -1)).toEqual(users.map((m) => [m, { storeInMemory: true }]));
          expect(saved.at(-1)?.[0]).toMatchObject({ role: "assistant", content: answer });
          expect(saved.at(-1)?.[1]).toEqual({
            storeInMemory: answer !== null && answer.trim() !== "",
          });
        },
      ),
      { numRuns: 25 },
    );
  });

  it("a failing session load or save only warns", async () => {
    const client = new LLMClient({ enableLangfuse: false });
    const steps: string[] = [];
    const { provider, session } = instrument(client, steps);
    session.getConversationHistory.mockRejectedValue(new Error("redis down"));
    session.addMessage.mockRejectedValue(new Error("redis down"));
    const response = await client.chat([{ role: "user", content: "hi" }], { sessionId: "s" });
    expect(response.content).toBe('{"a": 1}');
    expect(provider.acomplete).toHaveBeenCalledOnce();
  });

  it("loads the real @shyftlabs/continuum-headroom compressor on demand", async () => {
    // Default HEADROOM_MODE=local has no JS backend: fail-open passes the messages through.
    overrideSettings({
      headroomEnabled: true,
      headroomFailOpen: true,
      contextManagementEnabled: false,
    });
    const provider = fakeProvider();
    vi.spyOn(internals, "getProvider").mockReturnValue(provider);
    const compressor = await internals.getHeadroomCompressor();
    expect(typeof compressor.apply).toBe("function");
    await new LLMClient({ enableLangfuse: false }).chat([{ role: "user", content: "hi" }], {
      autoSession: false,
    });
    expect(provider.acomplete.mock.calls[0]?.[0]).toEqual([{ role: "user", content: "hi" }]);
  });
});
