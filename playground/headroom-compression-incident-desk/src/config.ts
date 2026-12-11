// Ported from playground/headroom-compression-incident-desk/config.py @ continuum 2.1.0 (minus the
// .env block, which lives in env.ts so importing this module never touches process.env).
//
// The sidecar is expected on :8787. preflight (sidecarHealth) reports, never blocks: a dead sidecar
// IS scenario 5, fail-open.

export const SIDECAR_BASE: string = process.env.HEADROOM_API_BASE ?? "http://127.0.0.1:8787";
export const SIDECAR_RESTART_CMD =
  "cd extensions/headroom && HEADROOM_CCR_BACKEND=memory HEADROOM_OFFLINE=1 HF_HUB_OFFLINE=1 uv run headroom proxy --port 8787";

/** `/health` of the sidecar: `{up: true, version, kompress_enabled}` or `{up: false, error, restart}`. */
export type SidecarHealth =
  | { up: true; version: unknown; kompress_enabled: boolean }
  | { up: false; error: string; restart: string };

const getJson = async (path: string): Promise<Record<string, unknown>> =>
  (await (
    await fetch(`${SIDECAR_BASE}${path}`, { signal: AbortSignal.timeout(3000) })
  ).json()) as Record<string, unknown>;

/**
 * GET /health on the sidecar. Returns `{up: false, ...}` when unreachable, which is not an error
 * for this rig (fail-open is scenario 5).
 */
export async function sidecarHealth(): Promise<SidecarHealth> {
  try {
    const body = await getJson("/health");
    const config = (body.config ?? {}) as Record<string, unknown>;
    return {
      up: true,
      version: body.version ?? null,
      kompress_enabled: !(config.disable_kompress ?? true),
    };
  } catch (e) {
    return { up: false, error: String(e), restart: SIDECAR_RESTART_CMD };
  }
}

/** GET /stats compression summary (for per-run deltas in the glassbox). */
export async function sidecarStats(): Promise<{
  requests_compressed: unknown;
  total_tokens_removed: unknown;
}> {
  try {
    const summary = ((await getJson("/stats")).summary ?? {}) as Record<string, unknown>;
    const c = (summary.compression ?? {}) as Record<string, unknown>;
    return {
      requests_compressed: c.requests_compressed ?? 0,
      total_tokens_removed: c.total_tokens_removed ?? 0,
    };
  } catch {
    return { requests_compressed: 0, total_tokens_removed: 0 };
  }
}

/** Settings of the incident desk agent. */
export interface IncidentConfig {
  mcpUrl: string;
  /**
   * Prefix on every LLM-facing tool name ("incident__search"), so it is part of the identity
   * policies, digest pins and alwaysPromote match by exact string. Keep it short and
   * environment-independent: the unset fallback derives from the transport and URL.
   */
  mcpServerName: string;
  /** Seconds. */
  mcpTimeout: number;
  agentName: string;
  model: string;
  temperature: number;
  maxTurns: number;
  systemInstructions: string;
}

/** An IncidentConfig with Python's defaults, overridden by `init`. */
export function incidentConfig(init: Partial<IncidentConfig> = {}): IncidentConfig {
  return {
    mcpUrl: "http://localhost:8921/mcp",
    mcpServerName: "incident",
    mcpTimeout: 15.0,
    agentName: "incident-desk",
    model: "gpt-4o-mini",
    temperature: 0.1,
    maxTurns: 10,
    systemInstructions:
      "You are Incident Desk, an on-call incident-investigation copilot for the checkout-api outage on 2026-07-08.\n" +
      "\n" +
      "RULES:\n" +
      "- Always fetch data with the tools; never invent ids, tokens, or amounts.\n" +
      "- Tool outputs may arrive COMPRESSED, with a marker like '[N lines compressed to M. Retrieve more: hash=abc...]'. If the compressed view does not contain the specific detail the user asked for, call continuum_headroom_retrieve with that hash to get the original content, then answer from it.\n" +
      "- Report exact values verbatim (order ids, incident tokens, amounts, config values). Be concise.",
    ...init,
  };
}

export const defaultConfig: IncidentConfig = incidentConfig();
