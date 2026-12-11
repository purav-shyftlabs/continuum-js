// Ported from playground/gateway-local-shop/config.py (ShopConfig). The .env loading lives in env.ts.

/** Settings of the local shop agent. */
export interface ShopConfig {
  mcpUrl: string;
  mcpTimeout: number;
  /**
   * Prefix on every LLM-facing tool name ("shop__search_products"), so it is part of the identity
   * that policies, digest pins and alwaysPromote match. Keep it short and environment-independent:
   * the unset fallback derives from the transport and URL, baking host and port into every name.
   */
  mcpServerName: string;
  agentName: string;
  /**
   * Sent as-is to the gateway, which routes to the provider. The `openai/` prefix is correct in
   * both modes: with no gateway the OpenAI provider strips it. Needs OPENAI_API_KEY in .env.
   */
  agentModel: string;
  /** Provider-specific body params, e.g. `{ reasoning_effort: "high" }`; null for `auto/*` tiers. */
  extraBody?: Record<string, unknown> | null;
  agentTemperature: number;
  maxTurns: number;
  /** "strict" | "modest" | "quality"; null falls back to SMART_GATEWAY_DEFAULT_MODE. */
  gatewayMode: string | null;
  enableMemory: boolean;
  enableSession: boolean;
  systemInstructions: string;
}

/** A ShopConfig with Python's defaults, overridden by `init`. */
export function shopConfig(init: Partial<ShopConfig> = {}): ShopConfig {
  return {
    mcpUrl: "http://localhost:8888/mcp",
    mcpTimeout: 10.0,
    mcpServerName: "shop",
    agentName: "shop-assistant",
    agentModel: "openai/gpt-5-mini", // "gpt-4o-mini", "anthropic/claude-opus-4-8", "auto/mid"
    extraBody: null,
    agentTemperature: 0.7,
    maxTurns: 10,
    gatewayMode: null,
    enableMemory: true,
    enableSession: true,
    systemInstructions: `You are a friendly pet shop assistant.
Help users find the right products for their pets, answer pet care questions, manage their cart, and checkout.
Be concise and helpful.`,
    ...init,
  };
}

export const defaultConfig: ShopConfig = shopConfig();
