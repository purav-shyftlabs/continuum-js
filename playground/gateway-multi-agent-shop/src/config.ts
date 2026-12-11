// Ported from playground/gateway-multi-agent-shop/config.py.
// The repo-root .env is loaded by `node --import ../_shared/load-env.ts` (spec 08 §7.0), before any
// @shyftlabs/continuum-* module reads settings. Gateway mode is controlled entirely by that .env:
//   Local gateway:  SMART_GATEWAY_URL=http://localhost:8787/v1 plus SMART_GATEWAY_API_KEY
//   Hosted gateway: SMART_GATEWAY_URL=https://continuum.shyftops.io/v1 plus SMART_GATEWAY_API_KEY
//   No gateway:     omit both vars, and the orchestrator routes directly to the provider

/** Settings of the multi-agent shop. */
export interface WorkflowShopConfig {
  mcpUrl: string;
  /**
   * Prefix on every LLM-facing tool name ("shop__search"), so it is part of the identity policies,
   * digest pins and alwaysPromote match by exact string. Keep it short and environment-independent:
   * the unset fallback derives from the transport and URL, baking host and port into each name.
   */
  mcpServerName: string;
  /** Seconds. */
  mcpTimeout: number;
  /** Placeholder model: the gateway provider translates it to auto/<tier> at runtime. */
  model: string;
  maxTurns: number;
  enableMemory: boolean;
  enableSession: boolean;
  /**
   * Per-agent gateway routing mode: "strict" | "modest" | "quality". Null falls back to the
   * SMART_GATEWAY_DEFAULT_MODE env var (default "modest").
   */
  gatewayMode: string | null;
  modeDescriptions: Record<string, string>;
}

/** A config with the Python dataclass defaults, overridden by `init`. */
export function workflowShopConfig(init: Partial<WorkflowShopConfig> = {}): WorkflowShopConfig {
  return {
    mcpUrl: "http://localhost:8890/mcp",
    mcpServerName: "shop",
    mcpTimeout: 10.0,
    model: "gpt-4o-mini",
    maxTurns: 10,
    enableMemory: true,
    enableSession: true,
    gatewayMode: null,
    modeDescriptions: {
      sequential: "search → recommend → add to cart  (3-step pipeline)",
      parallel: "search dogs + cats simultaneously, merge results",
      loop: "keep searching until a match under your budget is found",
      scatter: "analyse each of p1/p2/p3 in parallel, pick best value",
      supervised: "write a buying guide — supervisor retries if quality < 0.7",
      planner: "dynamic plan: LLM decides which steps to run",
      debate: "pro-premium vs pro-budget dog food — judge decides",
      reflection: "write a recommendation email — self-critique until PASS",
      router: "triage: route to search, cart, or support based on intent",
      handoff: "orchestrator plans, hands off to executor which calls MCP tools",
      "router-system-one": "router, with System One (SYSTEM_ONE_BACKEND) picking the route",
      "loop-system-one": "loop, with System One deciding when the search is complete",
      "reflection-system-one":
        "reflection, with System One approving a confident draft before the critic",
      "supervised-system-one":
        "supervised, with System One approving a confident step before the supervisor",
    },
    ...init,
  };
}

export const defaultConfig: WorkflowShopConfig = workflowShopConfig();
