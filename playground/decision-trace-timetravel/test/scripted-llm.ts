// TS-only: a scripted LLM that drives the close topologies the way their prompts ask, with no model.
// Each agent calls its offered tools in order (the threshold comes from the MATERIALITY_THRESHOLD_USD=
// / THRESHOLD_USED= lines in its context, else from get_materiality_policy), hands off when it
// can, and finally answers with the lines the next stage reads. The verdict is whatever
// compute_consolidation returned, so a threshold edit flips it exactly as the real tools decide.
type Dict = Record<string, unknown>;

const ORDER = [
  "get_close_data",
  "get_materiality_policy",
  "get_intercompany",
  "assess_materiality",
  "compute_consolidation",
];
const bare = (n: string) => n.slice(n.lastIndexOf("__") + 2);
const text = (m: Dict) => (typeof m.content === "string" ? m.content : "");
const lastMatch = (s: string, re: RegExp) => [...s.matchAll(re)].at(-1)?.[1];

/** The scripted client (`chat(messages, {tools})`, as the executor calls it) and its call count. */
export function scriptedLlm(): { chat: (m: Dict[], o?: Dict) => Promise<Dict>; calls: number } {
  const client = {
    calls: 0,
    async chat(messages: Dict[], options: Dict = {}): Promise<Dict> {
      client.calls++;
      const offered = ((options.tools as Dict[] | null) ?? []).map((t) =>
        String((t.function as Dict).name),
      );
      const lastUser = messages.findLastIndex((m) => m.role === "user");
      const turn = messages.slice(lastUser + 1);
      const called = new Map<string, string>(); // bare tool name -> its result
      for (const m of turn) {
        for (const tc of (m.tool_calls as Dict[] | undefined) ?? []) {
          const fn = tc.function as Dict;
          const result = turn.find((r) => r.role === "tool" && r.tool_call_id === tc.id);
          called.set(bare(String(fn.name)), result ? text(result) : "");
        }
      }
      // The whole prompt: sequential stages read earlier stages' lines from the pipeline context.
      const context = messages.map(text).join("\n");
      const policy = called.get("get_materiality_policy");
      const n =
        lastMatch(context, /THRESHOLD_USED=(\d+)/g) ??
        lastMatch(context, /MATERIALITY_THRESHOLD_USD=(\d+)/g) ??
        (policy ? String(JSON.parse(policy).materiality_threshold_usd) : undefined);

      const next = ORDER.find(
        (t) =>
          offered.some((o) => bare(o) === t) &&
          !called.has(t) &&
          !(t === "get_materiality_policy" && n !== undefined),
      );
      if (next) {
        const name = offered.find((o) => bare(o) === next) as string;
        const needsN = next === "assess_materiality" || next === "compute_consolidation";
        return toolCall(name, needsN ? { threshold_usd: Number(n) } : {});
      }
      const handoff = offered.find((o) => o.startsWith("handoff_to_"));
      if (handoff) return toolCall(handoff, {});

      const consolidation = called.get("compute_consolidation");
      const status = consolidation
        ? String(JSON.parse(consolidation).status)
        : lastMatch(context, /STATUS=(CLEAN|CONTROL_ISSUE)/g);
      const lines = ["Close narrated."];
      if (called.has("get_materiality_policy")) lines.push(`MATERIALITY_THRESHOLD_USD=${n}`);
      if (called.has("assess_materiality")) lines.push(`THRESHOLD_USED=${n}`);
      if (status) lines.push(`STATUS=${status}`, `DECISION: ${status}`);
      return answer(lines.join("\n"));
    },
  };
  return client;
}

let callSeq = 0;
function toolCall(name: string, args: Dict): Dict {
  const id = `call_${++callSeq}`;
  const tool_calls = [
    { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
  ];
  return { ...answer(null), tool_calls };
}

function answer(content: string | null): Dict {
  return {
    content,
    tool_calls: null,
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    model: "scripted",
  };
}
