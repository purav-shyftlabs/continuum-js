// Ported from playground/decision-trace-timetravel/config.py: the app settings (financial-close
// domain). The `.env` loading and DECISION_TRACE_* defaults live in load-env.ts, which `--import`
// runs before any @shyftlabs/continuum-* module reads settings.

/** Decision-Trace TimeTravel configuration. */
export interface TimetravelConfig {
  mcpUrl: string;
  /**
   * Prefix on every LLM-facing tool name ("trace__search"), so it is part of the identity policies,
   * digest pins and always_promote match by exact string. Keep it short and
   * environment-independent: the unset fallback derives from the transport and URL, baking host
   * and port into each name.
   */
  mcpServerName: string;
  /** Seconds. */
  mcpTimeout: number;
  /** gpt-4o follows the multi-step tool instructions reliably across topologies. */
  model: string;
  maxTurns: number;
  decisionTraceDetail: string;
  decisionTraceStore: string;
  decisionTraceCheckpoint: boolean;
  webPort: number;
  mcpPort: number;
}

export const defaultConfig: TimetravelConfig = {
  mcpUrl: "http://localhost:8896/mcp",
  mcpServerName: "trace",
  mcpTimeout: 15.0,
  model: "openai/gpt-4o",
  maxTurns: 12,
  decisionTraceDetail: "full",
  decisionTraceStore: "redis",
  decisionTraceCheckpoint: true,
  webPort: 8087,
  mcpPort: 8896,
};
