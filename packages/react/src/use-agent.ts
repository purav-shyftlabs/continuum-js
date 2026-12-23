"use client";
// TS-only: the React hook over an SSE agent endpoint (`toResponse` on the server).
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  type AgentAction,
  type AgentInput,
  type AgentState,
  agentReducer,
  initialAgentState,
} from "./agent-state.js";
import { readAgentStream } from "./read-stream.js";

type Dict = Record<string, unknown>;

/** Options of {@link useAgent}. */
export interface UseAgentOptions {
  /** The endpoint that returns `toResponse(runner.runStream(...))`; it gets a JSON POST. */
  api: string;
  /** Extra JSON fields sent with every request next to `input` (session id, user id, ...). */
  body?: Record<string, unknown>;
  /** Where `resume` POSTs `{ ...body, runId, decisions }`; `api` by default. */
  resumeApi?: string;
}

/** A decision for one paused call, keyed by its id in `resume(decisions)`. */
export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  reviewer?: string;
}

/** What {@link useAgent} returns: the chat state plus `send` and `stop`. */
export interface UseAgentResult extends AgentState {
  /**
   * POST `{ ...body, input }` to `api` and stream the reply; aborts a run still in progress.
   * `input` is text or a list of parts (text, image, file).
   */
  send(input: AgentInput): Promise<void>;
  /**
   * Answer the paused run (`status === "paused"`): POST `{ ...body, runId, decisions }` to
   * `resumeApi` and stream the rest of the reply. A pending call with no `approved: true` is denied.
   */
  resume(decisions: Record<string, ApprovalDecision>): Promise<void>;
  /** Abort the run in progress (the server stops iterating the agent stream). */
  stop(): void;
}

/**
 * Stream an agent run into React state. `send(input)` POSTs `{ ...body, input }` as JSON to `api`
 * and folds every event into `messages`, `content`, `events`, `status` and `error`. Unmounting
 * aborts the request. Call it from a client component.
 */
export function useAgent(options: UseAgentOptions): UseAgentResult {
  const [state, dispatch] = useReducer(agentReducer, initialAgentState);
  const active = useRef<AbortController | null>(null);
  const latest = useRef(options);
  latest.current = options;

  const stop = useCallback((): void => {
    active.current?.abort();
    active.current = null;
    dispatch({ type: "stop" });
  }, []);

  const pausedRunId = useRef<string | null>(null);
  pausedRunId.current = state.pausedRunId;

  const run = useCallback(async (start: AgentAction, payload: Dict, url: string): Promise<void> => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    dispatch(start);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...latest.current.body, ...payload }),
        signal: controller.signal,
      });
      for await (const event of readAgentStream(response)) {
        if (controller.signal.aborted) break;
        dispatch({ type: "event", event });
      }
      if (!controller.signal.aborted) dispatch({ type: "finish" });
    } catch (e) {
      if (controller.signal.aborted) return;
      dispatch({ type: "error", error: e instanceof Error ? e : new Error(String(e)) });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, []);

  const send = useCallback(
    (input: AgentInput): Promise<void> =>
      run({ type: "send", input }, { input }, latest.current.api),
    [run],
  );

  const resume = useCallback(
    async (decisions: Record<string, ApprovalDecision>): Promise<void> => {
      const runId = pausedRunId.current;
      if (runId === null) throw new Error("resume: no paused run");
      const { api, resumeApi } = latest.current;
      await run({ type: "resume" }, { runId, decisions }, resumeApi ?? api);
    },
    [run],
  );

  useEffect(() => () => active.current?.abort(), []);

  return { ...state, send, resume, stop };
}
