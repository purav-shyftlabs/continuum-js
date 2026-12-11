// The PlannerAgent's LLM prompts and plan parsing (continuum/agent/workflow/planner.py
// `_generate_plan`, `_maybe_replan`, `_replan_on_failure`, `_parse_steps`), byte-identical to Python.
import {
  getLogger,
  isPlainObject,
  pyLen,
  pySlice,
  pyStr,
  PY_WHITESPACE_CLASS as WS,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import type { BaseAgent } from "../base.js";
import type { PlanningConfig } from "../config-workflow.js";
import { pyError, pyGet, pyItem } from "../utils/py-compat.js";
import type { WorkflowLlmClient } from "./types.js";

const logger = getLogger("continuum.agent.workflow.planner");

/** One plan step as the LLM wrote it (`{"step_id", "agent_name"?, "instruction"}`). */
export type PlanStep = Record<string, unknown>;

/** A finished step: the plan step, its output (or error text) and whether it succeeded. */
export interface CompletedStep {
  step: PlanStep;
  output: string;
  success: boolean;
}

/** Planner mode: one worker agent ("single") or an agent pool ("pool"). */
export type PlannerMode = "single" | "pool";

const SINGLE_FORMAT = '{"step_id": "...", "instruction": "..."}';
const POOL_FORMAT = '{"step_id": "...", "agent_name": "...", "instruction": "..."}';
const LAST_STEP_RULE =
  "- If the goal produces a document or content piece across multiple steps, " +
  "the LAST step must combine all previous outputs into the final complete result\n";

/** The plan-generation prompt (Python `_generate_plan`). */
export function planPrompt(
  mode: PlannerMode,
  goal: string,
  maxSteps: number,
  agents: BaseAgent[],
): string {
  const head = `You are a planning agent. Break down the following goal into ordered steps.\n\nGoal: ${goal}\n\n`;
  if (mode === "single") {
    return (
      head +
      "Output a JSON object with this exact format:\n" +
      '{\n  "steps": [\n' +
      '    {"step_id": "1", "instruction": "<what to do in this step>"},\n' +
      "    ...\n" +
      "  ]\n}\n\n" +
      "Rules:\n" +
      `- Maximum ${maxSteps} steps\n` +
      "- Each step's output becomes the next step's input\n" +
      LAST_STEP_RULE +
      "- Output only valid JSON, nothing else"
    );
  }
  const catalog = agents
    .map((a) => {
      const brief =
        pyLen(a.instructions) > 100 ? `${pySlice(a.instructions, 0, 100)}...` : a.instructions;
      return `- ${a.name}: ${a.description || brief}`;
    })
    .join("\n");
  return (
    head +
    `Available agents:\n${catalog}\n\n` +
    "Output a JSON object with this exact format:\n" +
    '{\n  "steps": [\n' +
    '    {"step_id": "1", "agent_name": "<name from list>", "instruction": "<what this step does>"},\n' +
    "    ...\n" +
    "  ]\n}\n\n" +
    "Rules:\n" +
    "- Only use agents from the list above\n" +
    `- Maximum ${maxSteps} steps\n` +
    "- Each step's output becomes the next step's input\n" +
    LAST_STEP_RULE +
    "- Output only valid JSON, nothing else"
  );
}

/** The replan check after a successful step (Python `_maybe_replan`). */
export function replanPrompt(
  mode: PlannerMode,
  goal: string,
  remaining: PlanStep[],
  lastOutput: string,
  agents: BaseAgent[],
): string {
  const remainingStr = remaining
    .map(
      (s) =>
        `  ${pyStr(pyItem(s, "step_id"))}: ${pyStr(pyGet(s, "agent_name", ""))} — ${pyStr(pyItem(s, "instruction"))}`,
    )
    .join("\n");
  const hint =
    mode === "pool" ? `Available agents: ${agents.map((a) => a.name).join(", ")}\n\n` : "";
  return (
    `Goal: ${goal}\n\n` +
    `Last step output: ${pySlice(lastOutput, 0, 400)}\n\n` +
    `Remaining planned steps:\n${remainingStr}\n\n` +
    hint +
    "Does the remaining plan still make sense given the last output?\n" +
    'Reply ONLY with "CONTINUE" if valid, or a JSON object if replanning needed:\n' +
    `  {"steps": [${mode === "pool" ? POOL_FORMAT : SINGLE_FORMAT}]}`
  );
}

/** The replan prompt after a failed step (Python `_replan_on_failure`). */
export function failurePrompt(
  mode: PlannerMode,
  goal: string,
  completed: CompletedStep[],
  failedStep: PlanStep,
  error: string,
  agents: BaseAgent[],
): string {
  const hint =
    mode === "pool"
      ? `Available agents:\n${agents
          .map((a) => `- ${a.name}: ${a.description || pySlice(a.instructions, 0, 80)}`)
          .join("\n")}\n\n`
      : "";
  const completedStr = completed
    .filter((c) => c.success)
    .map((c) => `  ✅ ${pyStr(pyGet(c.step, "agent_name", ""))} — ${pySlice(c.output, 0, 100)}`)
    .join("\n");
  return (
    `Goal: ${goal}\n\n` +
    `Completed steps:\n${completedStr || "  (none)"}\n\n` +
    `Failed step: ${pyStr(pyGet(failedStep, "agent_name", ""))} — ${pyStr(pyItem(failedStep, "instruction"))}\n` +
    `Error: ${error}\n\n` +
    hint +
    "Generate a new plan for the remaining work (replacing the failed step).\n" +
    `Output JSON only: {"steps": [${mode === "pool" ? POOL_FORMAT : SINGLE_FORMAT}]}`
  );
}

const FENCED = new RegExp(`\`\`\`(?:json)?[${WS}]*(\\{[\\s\\S]*?\\})[${WS}]*\`\`\``, "u");

/**
 * The `steps` list of an LLM plan reply: a fenced `{…}` block wins, else the first balanced brace
 * span; any parse failure gives `[]` (Python `_parse_steps`).
 */
export function parseSteps(content: string): PlanStep[] {
  try {
    let text = content;
    const m = FENCED.exec(text);
    if (m) {
      text = m[1] as string;
    } else {
      let brace = 0;
      let start = -1;
      for (let idx = 0; idx < text.length; idx++) {
        const ch = text[idx];
        if (ch === "{") {
          if (start === -1) start = idx;
          brace += 1;
        } else if (ch === "}") {
          brace -= 1;
          if (brace === 0 && start !== -1) {
            text = text.slice(start, idx + 1);
            break;
          }
        }
      }
    }
    const data: unknown = JSON.parse(text);
    if (!isPlainObject(data)) throw new TypeError(`'${typeof data}' object has no attribute 'get'`);
    return pyGet(data, "steps", []) as PlanStep[];
  } catch (e) {
    logger.warning("PlannerAgent failed to parse steps: %s", e);
    return [];
  }
}

/**
 * One planning-model call (plan, replan check, replan on failure). A null client (a resumed run)
 * throws like Python's `None.chat`; the callers catch it.
 */
export function plannerChat(
  llmClient: WorkflowLlmClient | null,
  prompt: string,
  maxTokens: number,
  cfg: PlanningConfig,
  model: string,
): ReturnType<WorkflowLlmClient["chat"]> {
  if (llmClient === null) {
    throw pyError("AttributeError", "'NoneType' object has no attribute 'chat'");
  }
  return llmClient.chat([{ role: "user", content: prompt }], {
    config: new LLMConfig({
      model: cfg.planningModel || model,
      temperature: cfg.planningTemperature,
      maxTokens,
    }),
    autoSession: false,
  });
}
