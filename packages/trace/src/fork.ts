// Fork edits (continuum.agent.trace.fork): a pure edit of the messages restored from a checkpoint.
import { pyDeepEqual } from "@shyftlabs/continuum-core";
import { deepCopy } from "./types.js";

type Message = Record<string, unknown>;

/**
 * Return an edited copy of `messages` (the input is never mutated). Edits, applied in this order:
 * `system` (replace or prepend the system message), `set_tool_result` (`{tool_call_id, content}` on
 * every matching tool message), `replace_last_user`, `append` (a message dict, appended as-is).
 */
export function applyOverride(
  messages: Message[],
  override: Record<string, unknown> | null | undefined,
): Message[] {
  const msgs = deepCopy(messages);
  if (!override || Object.keys(override).length === 0) return msgs;

  if (Object.hasOwn(override, "system")) {
    const system = { role: "system", content: override.system };
    if (msgs.length && msgs[0]?.role === "system") msgs[0] = system;
    else msgs.unshift(system);
  }
  if (Object.hasOwn(override, "set_tool_result")) {
    const spec = override.set_tool_result as Message;
    const targetId = spec.tool_call_id ?? null;
    for (const m of msgs) {
      if (m.role === "tool" && pyDeepEqual(m.tool_call_id ?? null, targetId)) {
        m.content = spec.content ?? null;
      }
    }
  }
  if (Object.hasOwn(override, "replace_last_user")) {
    const last = msgs.findLast((m) => m.role === "user");
    if (last) last.content = override.replace_last_user;
  }
  if (Object.hasOwn(override, "append")) msgs.push(override.append as Message);
  return msgs;
}
