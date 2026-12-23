// TS-only: useAgent with part-list inputs (images, files) and with runs that pause for approval:
// a RUN_END carrying `interruptions` ends in status "paused", and `resume(decisions)` POSTs
// `{ ...body, runId, decisions }` and streams the rest into the same assistant reply.
import fc from "fast-check";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentState,
  agentReducer,
  type InputPart,
  initialAgentState,
} from "../../src/agent-state.js";
import { ev, type FakeCall, fakeEndpoint, flush, render } from "./use-agent-harness.js";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => vi.stubGlobal("window", { HTMLIFrameElement: class {} }));
afterEach(() => vi.unstubAllGlobals());

const text = fc.stringMatching(/^[a-z ]{0,10}$/);
const part: fc.Arbitrary<InputPart> = fc.oneof(
  text.map((t) => ({ type: "text" as const, text: t })),
  fc.base64String({ minLength: 4, maxLength: 16 }).map((data) => ({
    type: "image" as const,
    data,
    media_type: "image/png",
  })),
  fc.base64String({ minLength: 4, maxLength: 16 }).map((data) => ({
    type: "file" as const,
    data,
    media_type: "application/pdf",
  })),
);
const approval = fc.record({
  id: fc.stringMatching(/^call_[0-9]{1,3}$/),
  tool_name: fc.stringMatching(/^[a-z_]{1,10}$/),
  arguments: fc.dictionary(fc.stringMatching(/^[a-z]{1,5}$/), fc.string()),
});

describe("agentReducer: parts and pauses (TS-only)", () => {
  it("a part list becomes a user turn showing its text parts and keeping the parts", () => {
    fc.assert(
      fc.property(fc.array(part, { maxLength: 5 }), (parts) => {
        const s = agentReducer(initialAgentState, { type: "send", input: parts });
        const user = s.messages[0];
        expect(user?.parts).toEqual(parts);
        expect(user?.content).toBe(
          parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n"),
        );
      }),
    );
  });

  it("RUN_END interruptions -> paused with the pending calls; resume clears them and keeps the reply", () => {
    fc.assert(
      fc.property(fc.array(approval, { minLength: 1, maxLength: 3 }), text, (pending, before) => {
        let s: AgentState = agentReducer(initialAgentState, { type: "send", input: "go" });
        for (const e of [
          ev("content_delta", { content: before }),
          {
            ...ev("run_end", { content: "", turn_count: 1, interruptions: pending }),
            run_id: "r-paused",
          },
        ])
          s = agentReducer(s, { type: "event", event: e });
        s = agentReducer(s, { type: "finish" });
        expect(s.status).toBe("paused");
        expect(s.interruptions).toEqual(pending);
        expect(s.pausedRunId).toBe("r-paused");
        expect(s.content).toBe(before);
        s = agentReducer(s, { type: "resume" });
        expect(s.status).toBe("streaming");
        expect(s.interruptions).toEqual([]);
        expect(s.messages).toHaveLength(2);
        expect(s.content).toBe(before);
      }),
    );
  });

  it("malformed interruptions are dropped; an empty list is a normal end", () => {
    let s = agentReducer(initialAgentState, { type: "send", input: "go" });
    s = agentReducer(s, { type: "event", event: ev("run_end", { interruptions: [] }) });
    expect(agentReducer(s, { type: "finish" }).status).toBe("done");
    s = agentReducer(initialAgentState, { type: "send", input: "go" });
    s = agentReducer(s, {
      type: "event",
      event: ev("run_end", {
        interruptions: [null, 3, { id: 1 }, { id: "c", tool_name: "t", arguments: {} }],
      }),
    });
    expect(s.interruptions).toEqual([{ id: "c", tool_name: "t", arguments: {} }]);
  });
});

describe("useAgent: parts and resume (TS-only)", () => {
  it("send(parts) POSTs the part list as `input`", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(part, { minLength: 1, maxLength: 4 }), async (parts) => {
        const { calls } = fakeEndpoint();
        const h = render({ api: "/api/chat" });
        act(() => {
          void h.result.current.send(parts);
        });
        await flush();
        expect(JSON.parse((calls[0] as FakeCall).init.body as string)).toEqual({ input: parts });
        h.unmount();
      }),
      { numRuns: 10 },
    );
  });

  it("a paused run, then resume(decisions) POSTs runId and decisions to resumeApi and finishes", async () => {
    const { calls } = fakeEndpoint();
    const h = render({ api: "/api/chat", resumeApi: "/api/resume", body: { sessionId: "s1" } });
    act(() => {
      void h.result.current.send("go");
    });
    await flush();
    const pending = [{ id: "call_0", tool_name: "send", arguments: { text: "x" } }];
    const first = calls[0] as FakeCall;
    first.push({ ...ev("run_end", { content: "", interruptions: pending }), run_id: "r-1" });
    first.end();
    await flush();
    expect(h.result.current.status).toBe("paused");
    expect(h.result.current.interruptions).toEqual(pending);

    act(() => {
      void h.result.current.resume({ call_0: { approved: true } });
    });
    expect(h.result.current.status).toBe("streaming");
    await flush();
    const second = calls[1] as FakeCall;
    expect(second.url).toBe("/api/resume");
    expect(JSON.parse(second.init.body as string)).toEqual({
      sessionId: "s1",
      runId: "r-1",
      decisions: { call_0: { approved: true } },
    });
    second.push(ev("content_delta", { content: "sent" }));
    second.push(ev("run_end", { content: "sent", turn_count: 2 }));
    second.end();
    await flush();
    expect(h.result.current.status).toBe("done");
    expect(h.result.current.messages.at(-1)).toEqual({ role: "assistant", content: "sent" });
    expect(h.result.current.messages).toHaveLength(2);
    h.unmount();
  });

  it("resume defaults to `api`, and throws when no run is paused", async () => {
    const { calls } = fakeEndpoint();
    const h = render({ api: "/api/chat" });
    await expect(h.result.current.resume({})).rejects.toThrow(/no paused run/);
    act(() => {
      void h.result.current.send("go");
    });
    await flush();
    (calls[0] as FakeCall).push({
      ...ev("run_end", { interruptions: [{ id: "c", tool_name: "t", arguments: {} }] }),
      run_id: "r-2",
    });
    (calls[0] as FakeCall).end();
    await flush();
    act(() => {
      void h.result.current.resume({});
    });
    await flush();
    expect((calls[1] as FakeCall).url).toBe("/api/chat");
    h.unmount();
  });
});
