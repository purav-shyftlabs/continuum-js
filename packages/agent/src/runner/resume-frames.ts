// TS-only: the parts of a paused run state that say where it paused below the agent it was started
// with: `metadata.handoff_frames` (the parents of a handoff target that paused, root first) and
// `metadata.workflow` (the Sequential step that paused). Both are TS-only metadata, so RunState's
// Python keys are unchanged. Structure is checked here; resume.ts checks each frame's transcript.
import { isPlainObject } from "@shyftlabs/continuum-core";
import { ValueError } from "@shyftlabs/continuum-llm";
import { HANDOFF_FRAMES } from "../execution/executor-turn.js";
import type { RunState } from "../types/run-state.js";
import { tcId } from "../utils/tool-call.js";
import type { PausedStep } from "../workflow/sequential.js";

type Dict = Record<string, unknown>;

/** @internal One parent of the handoff target that paused. */
export interface HandoffFrame {
  agent: string;
  /** Its messages at the pause: the last assistant message holds `call`, unanswered. */
  messages: Dict[];
  /** Its turn when it handed off. */
  turn: number;
  /** The handoff tool call into the next frame (or into the agent that paused). */
  call: Dict;
}

/** @internal The Sequential step a workflow paused at, and what the steps before it returned. */
export type WorkflowStep = PausedStep;

const bad = (why: string): ValueError => new ValueError(`resume: ${why}`);
const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isCount = (v: unknown, min: number): v is number =>
  Number.isInteger(v) && (v as number) >= min;

/** @internal The agent a paused run was started with: the first frame's, else the one that paused. */
export function pausedRoot(paused: RunState): unknown {
  const frames = isPlainObject(paused.metadata) ? paused.metadata[HANDOFF_FRAMES] : undefined;
  return Array.isArray(frames) && isPlainObject(frames[0]) ? frames[0].agent : paused.currentAgent;
}

/**
 * @internal The state's handoff frames, structurally checked: agents distinct (the agent that
 * paused included), turns within max_turns, each `call_id` a call of the frame's last assistant
 * message. None when the run paused in the agent it was started with.
 */
export function handoffFrames(paused: RunState): HandoffFrame[] {
  const raw = isPlainObject(paused.metadata) ? paused.metadata[HANDOFF_FRAMES] : undefined;
  if (raw === undefined) return [];
  const invalid = bad(`state metadata.${HANDOFF_FRAMES} is invalid`);
  if (!Array.isArray(raw) || raw.length === 0) throw invalid;
  const frames = raw.map((f: unknown): HandoffFrame => {
    if (!isPlainObject(f)) throw invalid;
    const { agent, messages, turn, call_id: id } = f;
    if (!isNonEmpty(agent) || !isNonEmpty(id) || !isCount(turn, 1) || turn > paused.maxTurns) {
      throw invalid;
    }
    if (!Array.isArray(messages) || !messages.every(isPlainObject)) throw invalid;
    const at = messages.findLastIndex((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    const calls = at < 0 ? [] : ((messages[at] as Dict).tool_calls as unknown[]);
    const call = calls.find((tc) => isPlainObject(tc) && tcId(tc) === id);
    if (!isPlainObject(call)) throw invalid;
    return { agent, messages, turn, call };
  });
  const names = [...frames.map((f) => f.agent), paused.currentAgent];
  if (new Set(names).size !== names.length) throw invalid;
  return frames;
}

/** @internal A Sequential workflow's `metadata.workflow` block, checked against its step count. */
export function workflowStep(state: unknown, name: string, steps: number): WorkflowStep {
  const meta =
    isPlainObject(state) && isPlainObject(state.metadata) ? state.metadata.workflow : null;
  const responses = isPlainObject(meta) ? meta.responses : null;
  const isResponse = (r: unknown): boolean =>
    isPlainObject(r) && typeof r.agent === "string" && typeof r.content === "string";
  if (
    !isPlainObject(meta) ||
    meta.agent !== name ||
    !isCount(meta.step, 0) ||
    meta.step >= steps ||
    typeof meta.input !== "string" ||
    !Array.isArray(responses) ||
    responses.length > meta.step ||
    !responses.every(isResponse)
  ) {
    throw bad(`state metadata.workflow is missing or does not match workflow '${name}'`);
  }
  return { step: meta.step, input: meta.input, responses: responses as PausedStep["responses"] };
}
