// The text-mode ReAct helpers of continuum/agent/execution/executor.py (`_parse_react_action`,
// `_truncate_before_observation`). The loop itself is unused in 2.1.0 (react_mode uses the think
// tool) and is kept on Executor for API parity.
import { PY_WHITESPACE_CLASS, pyJsonLoads, pyStrip } from "@shyftlabs/continuum-core";

type Dict = Record<string, unknown>;

// Python `^Action:\s*(.+?)$` under re.MULTILINE: `.` and `$` only know "\n".
const ACTION_LINE = /(?:^|(?<=\n))Action:\s*([^\n]+?)(?=\n|$)/g;
const TRAILING_WS = new RegExp(`[${PY_WHITESPACE_CLASS}]+$`);

/** `[action, actionInput, finalAnswer]` of a ReAct-format response. */
export type ReactAction = [string | null, Dict | null, string | null];

/**
 * Parse a ReAct-format LLM response. The last `Action:` line wins; `Final Answer` returns the text
 * after `Final Answer:` (or the whole content); `Action Input:` JSON becomes a dict (`{}` when
 * invalid, `null` when missing).
 */
export function parseReactAction(content: string): ReactAction {
  const actions = [...content.matchAll(ACTION_LINE)];
  const last = actions.at(-1);
  if (last === undefined) return [null, null, null];
  const action = pyStrip(last[1] as string);

  if (action === "Final Answer") {
    const finalMatch = /Final Answer:\s*([\s\S]*?)$/.exec(content);
    const answer = finalMatch ? pyStrip(finalMatch[1] as string) : content;
    return ["Final Answer", null, answer];
  }

  const inputMatch = /Action Input:\s*(\{[\s\S]*?\})/.exec(content);
  let actionInput: Dict | null = null;
  if (inputMatch) {
    try {
      // The match starts with "{" and ends with "}", so valid JSON is always an object.
      actionInput = pyJsonLoads(inputMatch[1] as string) as Dict;
    } catch {
      actionInput = {};
    }
  }
  return [action, actionInput, null];
}

/** Strip a fabricated `Observation:` the LLM wrote, so the real one can be injected. */
export function truncateBeforeObservation(content: string): string {
  const at = content.indexOf("\nObservation:");
  return at >= 0 ? content.slice(0, at).replace(TRAILING_WS, "") : content;
}
