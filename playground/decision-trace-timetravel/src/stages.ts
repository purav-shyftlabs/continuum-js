// Ported from playground/decision-trace-timetravel/agents.py (helpers and shared close stages): the
// prompts every decider shares, bare-name tool selection and the full and compact close pipelines.
import { AgentConfig, AgentMemoryConfig, BaseAgent } from "@shyftlabs/continuum-agent";
import type { ToolDefinition } from "@shyftlabs/continuum-llm";
import type { ToolExecutor } from "@shyftlabs/continuum-tools";

export type Tools = ToolDefinition[];

export const MEM: AgentMemoryConfig = new AgentMemoryConfig({
  searchMemories: false,
  storeMemories: false,
});
export const CFG: AgentConfig = new AgentConfig({ logToSession: false, sessionHistoryTurns: 0 });

/** The decision tail every deciding agent must emit, so the UI/outcome detects it. */
export const DECIDE_TAIL: string =
  "End your reply with EXACTLY these two lines (matching the tool's status field):\n" +
  "STATUS=<CLEAN or CONTROL_ISSUE>\n" +
  "DECISION: CLEAN   (or)   DECISION: CONTROL_ISSUE";

/** How every decider must obtain the threshold: deterministically, never by asking. */
export const GET_THRESHOLD: string =
  "Obtain the materiality threshold first: if your input contains a line " +
  "'MATERIALITY_THRESHOLD_USD=<n>', use that integer n; OTHERWISE you MUST call " +
  "get_materiality_policy and use its materiality_threshold_usd. Never ask the user " +
  "for the threshold, never request it, and never stop without computing — always " +
  "proceed to the tools below.\n";

/** `trace__get_close_data` -> `get_close_data`; a bare name passes through. */
export function bare(name: string): string {
  const i = name.lastIndexOf("__");
  return (i < 0 ? name : name.slice(i + 2)) || name;
}

/**
 * Select this stage's tools by BARE name, whatever the server prefix is. Tool definitions from
 * `MCPUtil.getFunctionTools()` are namespaced (`trace__get_close_data`); matching the full string
 * would select nothing, and an LLM with no tools does not fail, it narrates (observed live in
 * Python: invented thresholds and verdicts without `compute_consolidation` ever being called).
 * Throws instead of returning a short list: a stage missing a tool is invisible downstream.
 */
export function selectTools(tools: Tools, names: Set<string>): Tools {
  const selected = tools.filter((t) => names.has(bare(t.function?.name ?? "")));
  const found = new Set(selected.map((t) => bare(t.function?.name ?? "")));
  const missing = [...names].filter((n) => !found.has(n)).sort();
  if (missing.length) {
    const available = tools.map((t) => t.function?.name ?? "").sort();
    throw new Error(
      `No tool matching ${JSON.stringify(missing)}. Available: ${JSON.stringify(available)}. ` +
        "Stage tool sets are written bare and matched on the part after " +
        "'<server>__'; check the name against server.ts.",
    );
  }
  return selected;
}

/** A plain stage agent; with `toolNames` it gets those tools and the executor. */
export function agent(
  name: string,
  instructions: string,
  tools: Tools,
  te: ToolExecutor | null,
  model: string,
  toolNames?: string[],
): BaseAgent {
  const withTools = toolNames?.length
    ? { tools: selectTools(tools, new Set(toolNames)), toolExecutor: te }
    : {};
  return new BaseAgent({ name, instructions, model, memoryConfig: MEM, config: CFG, ...withTools });
}

/** The faithful 6-stage close (local/glassbox), name-prefixed by mode `p`. */
export function fullCloseStages(
  p: string,
  tools: Tools,
  te: ToolExecutor | null,
  model: string,
): BaseAgent[] {
  return [
    agent(
      `${p}-ingest`,
      "You are the ingestion agent. Call get_close_data and confirm the entities and " +
        "their combined totals in one short paragraph. Never alter figures.",
      tools,
      te,
      model,
      ["get_close_data"],
    ),
    agent(
      `${p}-reconcile`,
      "You are the reconciliation agent. Call get_close_data for the discrepancies and " +
        "get_materiality_policy for the threshold. Give a one-line risk note per " +
        "discrepancy. Do NOT change amounts or ids.\nYour reply MUST end with EXACTLY:\n" +
        "MATERIALITY_THRESHOLD_USD=<the materiality_threshold_usd integer from the policy>",
      tools,
      te,
      model,
      ["get_close_data", "get_materiality_policy"],
    ),
    agent(
      `${p}-variance`,
      "You are the variance & materiality agent. Your input contains a line " +
        "'MATERIALITY_THRESHOLD_USD=<n>'. Read that integer as the threshold.\n" +
        "Call assess_materiality with threshold_usd=that integer. Narrate which " +
        "discrepancies are material, calling out any affects_balance item waived as " +
        "immaterial.\nYour reply MUST end with EXACTLY:\nTHRESHOLD_USED=<that integer>",
      tools,
      te,
      model,
      ["assess_materiality"],
    ),
    agent(
      `${p}-intercompany`,
      "You are the intercompany eliminations agent. Call get_intercompany and confirm " +
        "which transactions are eliminated on consolidation, in one short paragraph.",
      tools,
      te,
      model,
      ["get_intercompany"],
    ),
    agent(
      `${p}-consolidate`,
      "You are the consolidation agent. Find the line 'THRESHOLD_USED=<n>' from the " +
        "variance step in the prior context and read the integer n.\nCall " +
        "compute_consolidation with threshold_usd=n. Narrate whether the suspense account " +
        "nets to zero (do not recompute).\n" +
        DECIDE_TAIL,
      tools,
      te,
      model,
      ["compute_consolidation"],
    ),
    agent(
      `${p}-report`,
      "You are the reporting agent. Your input contains a 'STATUS=<CLEAN|CONTROL_ISSUE>' " +
        "line from the consolidation step — that is the authoritative verdict. Do NOT " +
        "re-judge it: a material discrepancy that was BOOKED and nets the suspense to zero " +
        "is CLEAN, not a control issue.\nWrite a 2-3 sentence controller-to-CFO summary, " +
        "then end with EXACTLY one line whose value MUST equal that STATUS:\n" +
        "DECISION: CLEAN   (or)   DECISION: CONTROL_ISSUE",
      tools,
      te,
      model,
    ),
  ];
}

/**
 * A 3-stage close core (intake emits the threshold → variance → decide), so a fork of the
 * Variance stage replays intake and flips the verdict.
 */
export function compactCloseStages(
  p: string,
  tools: Tools,
  te: ToolExecutor | null,
  model: string,
): BaseAgent[] {
  return [
    agent(
      `${p}-intake`,
      "You are the close intake agent. Call get_close_data (discrepancies) and " +
        "get_materiality_policy (threshold). Restate the discrepancies in one short " +
        "paragraph.\nYour reply MUST end with EXACTLY:\n" +
        "MATERIALITY_THRESHOLD_USD=<the materiality_threshold_usd integer>",
      tools,
      te,
      model,
      ["get_close_data", "get_materiality_policy"],
    ),
    agent(
      `${p}-variance`,
      "You are the variance agent. Read 'MATERIALITY_THRESHOLD_USD=<n>' from your input. " +
        "Call assess_materiality with threshold_usd=n. Narrate the material vs waived " +
        "items.\nYour reply MUST end with EXACTLY:\nTHRESHOLD_USED=<n>",
      tools,
      te,
      model,
      ["assess_materiality"],
    ),
    agent(
      `${p}-decide`,
      "You are the consolidation & decision agent. Read 'THRESHOLD_USED=<n>' from the " +
        "prior context. Call compute_consolidation with threshold_usd=n and narrate " +
        "whether the suspense nets to zero.\n" +
        DECIDE_TAIL,
      tools,
      te,
      model,
      ["compute_consolidation"],
    ),
  ];
}
