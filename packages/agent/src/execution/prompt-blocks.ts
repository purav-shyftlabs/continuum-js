// The message builder's fixed prompt blocks (continuum/agent/execution/message_builder.py): the
// memory rendering with provenance fencing, the ReAct scaffold and the cache breakpoint key.
import { isPlainObject, pyStr } from "@shyftlabs/continuum-core";
import { fenceUntrusted, MEMORY_INSTRUCTION, MEMORY_TAG } from "@shyftlabs/continuum-llm";
import { PROVENANCE_LABELS_KEY } from "@shyftlabs/continuum-memory";

/** Header of the clean (untainted) retrieved-memory block. */
export const MEMORY_HEADER = "User profile (long-term preferences and context):";

/**
 * `context.metadata` key: index of the first prompt block whose bytes change from turn to turn
 * (retrieved memory, pipeline context). The executor places the prompt-cache marker before it.
 * Kept on the metadata, not the message dicts, so no unknown key rides along to the provider.
 */
export const CACHE_BREAKPOINT_KEY = "cache_breakpoint_index";

/**
 * Render retrieved memories, fencing only the rows provenance marks untrusted. Clean rows (no
 * labels; every row written before provenance existed) render exactly as before under
 * {@link MEMORY_HEADER}; labelled rows go inside a `recalled_memory` envelope with its rule.
 * Only a list of strings counts as labels: a str or dict would be read character by character.
 */
export function renderMemoryContext(memories: readonly unknown[]): string {
  if (memories.length === 0) return "";
  const clean: string[] = [];
  const untrusted: string[] = [];
  for (const m of memories) {
    // A row shaped unexpectedly renders its repr rather than vanishing.
    const row = isPlainObject(m) ? m : null;
    const text = row ? (Object.hasOwn(row, "memory") ? row.memory : pyStr(row)) : pyStr(m);
    const meta = row?.metadata;
    const labels = isPlainObject(meta) ? meta[PROVENANCE_LABELS_KEY] : null;
    if (Array.isArray(labels) && labels.some((x) => typeof x === "string")) {
      untrusted.push(pyStr(text));
    } else {
      clean.push(pyStr(text));
    }
  }
  const bullets = (rows: string[]): string => rows.map((t) => `- ${t}\n`).join("");
  const parts: string[] = [];
  if (clean.length > 0) parts.push(`${MEMORY_HEADER}\n${bullets(clean)}`);
  if (untrusted.length > 0) {
    const body = bullets(untrusted).replace(/\n+$/, "");
    parts.push(`${MEMORY_INSTRUCTION}\n${fenceUntrusted(body, MEMORY_TAG)}`);
  }
  return parts.join("\n");
}

const REACT_TEMPLATE_BASE = `
Before answering, call the 'think' tool to reason step by step.
Then give your final answer.
`;

const reactTemplateWithTools = (toolList: string): string => `
Before calling any tool or giving a final answer, call the 'think' tool to reason step by step.

Example flow:
1. think(thought="I need X, so I will call tool Y with Z")
2. Call the actual tool
3. think(thought="The result shows X, now I need to...") — if more steps needed
4. Give your final answer

Available tools (besides 'think'):
${toolList}
`;

/** The ReAct scaffold, listing `- name: description` for each tool except `think`. */
export function buildReactTemplate(agent: { getToolsForLlm?: () => unknown[] }): string {
  const tools = typeof agent.getToolsForLlm === "function" ? agent.getToolsForLlm() : [];
  const lines: string[] = [];
  for (const t of tools) {
    const fn = ((t as Record<string, unknown>).function ?? {}) as Record<string, unknown>;
    const name = (fn.name ?? "") as string;
    if (!name || name === "think") continue; // think is internal to ReAct
    const desc = (fn.description ?? "") as string;
    lines.push(desc ? `- ${name}: ${desc}` : `- ${name}`);
  }
  return lines.length > 0 ? reactTemplateWithTools(lines.join("\n")) : REACT_TEMPLATE_BASE;
}
