// Ported from playground/data-label-clinic/agent.py (ClinicAgent._consume_stream and chat_stream):
// the streaming twin of chat(), the SAME enforcement observed live.
//
// The cloud attempt streams until the PHI taint trips the model-routing deny mid-run; a `reroute`
// event follows and the turn re-streams on the on-prem model. The closing `done` event carries the
// same glassbox payload as chat(). Scanner ON: sanitized per-turn `message` events (no token
// typing); OFF: live `token` deltas (visible typing, unredacted).
import { EventType } from "@shyftlabs/continuum-agent";
import { ModelAccessDeniedError } from "@shyftlabs/continuum-core";
import type { ClinicAgent } from "./agent.ts";
import { head, MEMORY_BLOCKED, rerouteEvent, SSN_MASKED, s1Capture } from "./agent.ts";
import { PHI } from "./config.ts";

/** One SSE payload: token, message, tool, gate, reroute, or the final `done`. */
export type ChatStreamEvent = Record<string, unknown> & { type: string };

interface Final {
  type: "__final__";
  content: string;
  tools_called: string[];
  tool_blocks: string[];
}

/** Pull `source` with each `next()` inside the capture context (async generators run in the caller's). */
async function* captured<T>(source: AsyncGenerator<T>, sink: string[] | null): AsyncGenerator<T> {
  try {
    while (true) {
      const step =
        sink === null ? await source.next() : await s1Capture.run(sink, () => source.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await source.return(undefined);
  }
}

/**
 * Consume ONE runStream attempt on `model`: live UI events, then a `__final__` event with the
 * turn's content, tools called and tool-block gate messages. Throws ModelAccessDeniedError when
 * the routing gate denies this model mid-run.
 */
async function* consumeStream(
  clinic: ClinicAgent,
  message: string,
  model: string,
  userId: string,
  conversationId: string,
  sessionId: string | null,
  sink: string[] | null,
): AsyncGenerator<ChatStreamEvent | Final> {
  clinic._agent.model = model;
  let content = "";
  const toolsCalled: string[] = [];
  const toolBlocks: string[] = [];
  const stream = clinic._runner.runStream(clinic._agent, message, {
    sessionId,
    conversationId,
    userId,
  });
  for await (const ev of captured(stream, sink)) {
    if (ev.type === EventType.CONTENT_DELTA) {
      const delta = String(ev.data.content ?? "");
      content += delta;
      yield { type: "token", text: delta };
    } else if (ev.type === EventType.CONTENT_COMPLETE) {
      // Scanner active: one sanitized message per turn; the final one is the visible answer.
      content = String(ev.data.content ?? "");
      yield { type: "message", text: content };
    } else if (ev.type === EventType.TOOL_CALL_START) {
      const name = String(ev.data.tool_name ?? "");
      if (name) {
        toolsCalled.push(name);
        yield { type: "tool", name };
      }
    } else if (ev.type === EventType.TOOL_CALL_END) {
      const result = String(ev.data.result ?? "");
      if (result.includes("POLICY DENIED")) {
        const msg = `🛡️ TOOL — blocked: ${head(result, 200)}`;
        toolBlocks.push(msg);
        // Yielded LIVE as well: the cloud attempt can throw before reaching __final__.
        yield { type: "gate", text: msg };
      }
    }
  }
  yield { type: "__final__", content, tools_called: toolsCalled, tool_blocks: toolBlocks };
}

/** See the module comment; `clinic.chatStream` delegates here. */
export async function* chatStream(
  clinic: ClinicAgent,
  message: string,
  userId: string,
  conversationId: string,
  scannerOn = true,
  systemOneOn = false,
): AsyncGenerator<ChatStreamEvent> {
  if (!clinic._initialized) await clinic.initialize();
  const cfg = clinic.config;
  const sessionId = await clinic._ensureSession(userId, conversationId);
  clinic._applyScanner(scannerOn);
  const s1Lines: string[] = [];
  const sink = systemOneOn ? s1Lines : null;
  clinic._applySystemOne(systemOneOn);
  let modelUsed = cfg.cloudModel;
  let final: Omit<Final, "type"> = { content: "", tools_called: [], tool_blocks: [] };

  // Gate events and tools are collected across BOTH attempts and de-duplicated, so a tool block
  // seen on the cloud attempt survives the reroute.
  const gateEvents: string[] = [];
  const toolsCalled: string[] = [];
  const addGate = (msg: string) => {
    if (!gateEvents.includes(msg)) gateEvents.push(msg);
  };
  const addTool = (name: string) => {
    if (!toolsCalled.includes(name)) toolsCalled.push(name);
  };

  async function* drain(model: string): AsyncGenerator<ChatStreamEvent> {
    for await (const ev of consumeStream(
      clinic,
      message,
      model,
      userId,
      conversationId,
      sessionId,
      sink,
    )) {
      if (ev.type === "__final__") {
        final = ev as Final;
        for (const b of final.tool_blocks) addGate(b);
        for (const t of final.tools_called) addTool(t);
      } else {
        if (ev.type === "tool") addTool(String(ev.name));
        else if (ev.type === "gate") addGate(String(ev.text));
        yield ev as ChatStreamEvent;
      }
    }
  }

  try {
    try {
      yield* drain(cfg.cloudModel);
    } catch (e) {
      if (!(e instanceof ModelAccessDeniedError)) throw e;
      // PHI taint tripped the cloud-model deny mid-run: re-stream on the on-prem model.
      const reroute = rerouteEvent(cfg.cloudModel, e);
      addGate(reroute);
      yield { type: "reroute", text: reroute };
      modelUsed = cfg.onpremModel;
      yield* drain(cfg.onpremModel);
    }
  } finally {
    clinic._agent.model = cfg.cloudModel; // reset for the next request
    clinic._applyScanner(true);
    clinic._applySystemOne(false);
  }

  if (systemOneOn) for (const event of clinic._systemOneEvents(s1Lines)) addGate(event);

  // In this clinic any PHI taint denies the cloud model, so a reroute IS the taint signal.
  const tainted = modelUsed === cfg.onpremModel;
  const taint = tainted ? [PHI] : [];
  if (tainted && clinic.memoryClient() !== null) {
    const decision = clinic.policyStore.check([cfg.agentName, ...taint], `memory:${userId}`);
    if (!decision.allowed) gateEvents.push(MEMORY_BLOCKED);
  }
  if ((final.content || "").includes("[SSN REDACTED]")) gateEvents.push(SSN_MASKED);
  yield {
    type: "done",
    response: final.content || "",
    taint,
    model_used: modelUsed,
    gate_events: gateEvents,
    tools_called: toolsCalled,
  };
}
