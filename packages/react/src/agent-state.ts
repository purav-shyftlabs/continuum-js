// TS-only: the state of a streamed chat, as a pure reducer (the `useAgent` hook drives it).
import type { AgentEventDict } from "./read-stream.js";

/**
 * One part of a multimodal input (the server's `ContentPart`): text, an image (`url`, or base64
 * `data` with `media_type`) or a PDF file (base64 `data` with `media_type`).
 */
export type InputPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      url?: string;
      data?: string;
      media_type?: string;
      detail?: "auto" | "low" | "high";
    }
  | { type: "file"; data: string; media_type: string; filename?: string };

/** What `send` takes: text, or a list of parts. */
export type AgentInput = string | InputPart[];

/** One chat turn shown in the UI; `parts` is set when the user sent a part list. */
export interface ChatTurn {
  role: "user" | "assistant";
  /** The text (of the text parts, joined by newlines, for a part list). */
  content: string;
  parts?: InputPart[];
}

/** A tool call the run paused on (RUN_END `interruptions`), waiting for `resume`. */
export interface PendingApproval {
  id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
}

/**
 * `idle` before the first send or after `stop()`; `paused` when the run waits for approval;
 * `error` after RUN_ERROR or a failed request.
 */
export type AgentStatus = "idle" | "streaming" | "paused" | "done" | "error";

/** The state `useAgent` exposes. */
export interface AgentState {
  /** Every turn so far; the last one is the assistant reply being streamed. */
  messages: ChatTurn[];
  /** The text of the current (last) assistant reply. */
  content: string;
  /** Every event of the current run, in order. */
  events: AgentEventDict[];
  status: AgentStatus;
  error: Error | null;
  /** The calls the paused run waits on; empty unless `status` is `paused`. */
  interruptions: PendingApproval[];
  /** The paused run's id: the key the server stored its state under (`onPause`). */
  pausedRunId: string | null;
}

/** An input to {@link agentReducer}. */
export type AgentAction =
  | { type: "send"; input: AgentInput }
  | { type: "resume" }
  | { type: "event"; event: AgentEventDict }
  | { type: "error"; error: Error }
  | { type: "finish" }
  | { type: "stop" };

/** The state before the first send. */
export const initialAgentState: AgentState = {
  messages: [],
  content: "",
  events: [],
  status: "idle",
  error: null,
  interruptions: [],
  pausedRunId: null,
};

/** The user turn for an input: a part list shows its text and keeps the parts. */
function userTurn(input: AgentInput): ChatTurn {
  if (typeof input === "string") return { role: "user", content: input };
  const text = input.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  return { role: "user", content: text, parts: input };
}

function isApproval(v: unknown): v is PendingApproval {
  if (v === null || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return typeof p.id === "string" && typeof p.tool_name === "string";
}

/** Replace the last turn (the assistant reply) with `content`. */
function withReply(state: AgentState, content: string): AgentState {
  return {
    ...state,
    content,
    messages: [...state.messages.slice(0, -1), { role: "assistant", content }],
  };
}

/**
 * The next chat state. CONTENT_DELTA appends to the reply; CONTENT_COMPLETE and a non-empty
 * RUN_END `content` replace it (they carry the final text, after output scanners); RUN_ERROR
 * sets `error`.
 */
export function agentReducer(state: AgentState, action: AgentAction): AgentState {
  switch (action.type) {
    case "send":
      return {
        messages: [...state.messages, userTurn(action.input), { role: "assistant", content: "" }],
        content: "",
        events: [],
        status: "streaming",
        error: null,
        interruptions: [],
        pausedRunId: null,
      };
    case "resume":
      // The resumed run continues the same assistant reply.
      return { ...state, events: [], status: "streaming", error: null, interruptions: [] };
    case "event": {
      const { event } = action;
      const next = { ...state, events: [...state.events, event] };
      const text = event.data.content;
      if (event.type === "content_delta" && typeof text === "string") {
        return withReply(next, state.content + text);
      }
      if (
        (event.type === "content_complete" || event.type === "run_end") &&
        typeof text === "string" &&
        text
      ) {
        return withReply(next, text);
      }
      const pending = event.data.interruptions;
      if (event.type === "run_end" && Array.isArray(pending) && pending.length > 0) {
        return { ...next, interruptions: pending.filter(isApproval), pausedRunId: event.run_id };
      }
      if (event.type === "run_error") {
        return { ...next, status: "error", error: new Error(String(event.data.error ?? "")) };
      }
      return next;
    }
    case "error":
      return { ...state, status: "error", error: action.error };
    case "finish":
      if (state.status !== "streaming") return state;
      return { ...state, status: state.interruptions.length > 0 ? "paused" : "done" };
    case "stop":
      return state.status === "streaming" ? { ...state, status: "idle" } : state;
  }
}
