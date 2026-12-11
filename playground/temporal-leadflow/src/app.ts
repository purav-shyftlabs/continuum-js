// Port of web.py (app, lifespan and routes): LeadFlow, AI lead discovery and outreach, on Hono.
//
// Steps exercised:
//   1. Parallel scraping   (Temporal ParallelStep)
//   2. Scoring & ranking   (BaseAgent + outputSchema RankedLeadList)
//   3. Human review gate   (Temporal ApprovalStep + HumanInLoopManager)
//   4. Voice outreach      (BaseAgent + FakeTwilioMCP + Handoff returnToParent)
//   5. Campaign durability (Temporal AgentWorkflow -- survives restarts)
//   7. Observability       (Langfuse traces tagged with campaign_id)
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { zValidator } from "@hono/zod-validator";
import { PY_WHITESPACE_CLASS, pyIsoNow, pyStrip } from "@shyftlabs/continuum-core";
import {
  getPendingApprovalsQuery,
  getStatusQuery,
  HumanInLoopManager,
  TemporalClient,
  TemporalConfig,
} from "@shyftlabs/continuum-temporal";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { defaultConfig, LeadFlowConfig } from "./config.ts";
import { parseRankedLeadList } from "./schemas.ts";
import { buildWorkflowInput } from "./temporal/campaign.ts";
import { setupRegistry, startWorker, stopWorker } from "./temporal/worker.ts";

const HTML_PAGE = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

// ── App state ────────────────────────────────────────────────────────────────

interface CampaignMeta {
  niche: string;
  location: string;
  workflow_id: string;
  started_at: string;
}

let temporalClient: TemporalClient | null = null;
let hitlManager: HumanInLoopManager | null = null;
let appConfig: LeadFlowConfig = defaultConfig;
// campaign_id -> {niche, location, workflow_id, started_at}
const campaigns = new Map<string, CampaignMeta>();

/** Lifespan start: connect Temporal, register the agents and start the worker. */
export async function startup(config: LeadFlowConfig = defaultConfig): Promise<void> {
  appConfig = config;
  try {
    const client = new TemporalClient(
      new TemporalConfig({
        host: config.temporalHost,
        namespace: config.temporalNamespace,
        task_queue: config.taskQueue,
      }),
    );
    await client.connect();
    temporalClient = client;
    hitlManager = new HumanInLoopManager(client);
    const registry = await setupRegistry(config);
    await startWorker(client, registry, config);
  } catch (e) {
    console.log("[LeadFlow] Temporal unavailable: %s. Campaign routes will return 503.", String(e));
  }
}

/** Lifespan end: stop the worker and disconnect. */
export async function shutdown(): Promise<void> {
  await stopWorker();
  await temporalClient?.disconnect();
  temporalClient = null;
  hitlManager = null;
}

// ── Request models ────────────────────────────────────────────────────────────

const StartCampaignRequest = z.object({
  niche: z.string(),
  location: z.string(),
  model: z.string().default("gemini/gemini-2.5-flash"),
  leads_per_source: z.number().int().default(5),
});

const ApproveRequest = z.object({
  decided_by: z.string().default("user"),
  reason: z.string().default(""),
});

const detail = (c: Context, status: ContentfulStatusCode, message: string) =>
  c.json({ detail: message }, status);

// FastAPI's 422 body: {"detail": [{type, loc, msg, input}]}.
const json = <T extends z.ZodTypeAny>(schema: T) =>
  zValidator("json", schema, (result, c) => {
    if (result.success) return;
    const body = (result as { data?: unknown }).data;
    const errors = result.error.issues.map((i) => {
      const missing = i.code === "invalid_type" && i.received === "undefined";
      return {
        type: missing ? "missing" : i.code,
        loc: ["body", ...i.path],
        msg: missing ? "Field required" : i.message,
        input: body,
      };
    });
    return c.json({ detail: errors }, 422);
  });

// ── API routes ────────────────────────────────────────────────────────────────

export const app: Hono = new Hono();

app.get("/health", (c) => c.json({ ok: true, temporal: temporalClient !== null }));

app.post("/campaign", json(StartCampaignRequest), async (c) => {
  if (!temporalClient) return detail(c, 503, "Temporal not connected");
  const req = c.req.valid("json");

  const campaignId = `lf-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const cfg = new LeadFlowConfig({
    model: req.model,
    leadsPerSource: req.leads_per_source,
    temporalHost: appConfig.temporalHost,
    taskQueue: appConfig.taskQueue,
  });
  const wfInput = buildWorkflowInput(req.niche, req.location, campaignId, cfg);
  const handle = await temporalClient.runAgentWorkflow(wfInput, {
    id: campaignId,
    taskQueue: cfg.taskQueue,
  });

  campaigns.set(campaignId, {
    niche: req.niche,
    location: req.location,
    workflow_id: handle.workflowId,
    started_at: pyIsoNow().slice(0, -"+00:00".length), // datetime.utcnow().isoformat()
  });
  return c.json({ campaign_id: campaignId, workflow_id: handle.workflowId });
});

app.get("/campaign/:id/status", async (c) => {
  const campaignId = c.req.param("id");
  const meta = campaigns.get(campaignId);
  if (!meta) return detail(c, 404, "Campaign not found");
  if (!temporalClient) return detail(c, 503, "Temporal not connected");

  let status: Record<string, unknown>;
  let pending: Record<string, unknown>[];
  try {
    const handle = await temporalClient.getWorkflowHandle(campaignId);
    status = await handle.query(getStatusQuery);
    pending = await handle.query(getPendingApprovalsQuery);
  } catch (e) {
    return c.json({
      campaign_id: campaignId,
      error: e instanceof Error ? e.message : String(e),
      ...meta,
    });
  }

  const leads = pending.length ? tryParseLeads(String(pending[0]?.context ?? "")) : null;
  return c.json({
    campaign_id: campaignId,
    niche: meta.niche,
    location: meta.location,
    started_at: meta.started_at,
    ...status,
    pending_approvals: pending,
    leads,
  });
});

for (const decision of ["approve", "reject"] as const) {
  app.post(`/campaign/:id/${decision}`, json(ApproveRequest), async (c) => {
    if (!hitlManager) return detail(c, 503, "Temporal not connected");
    const campaignId = c.req.param("id");
    const req = c.req.valid("json");

    const pending = await hitlManager.getPendingApprovals(campaignId);
    if (!pending.length) return detail(c, 400, "No pending approval for this campaign");

    const requestId = String(pending[0]?.request_id);
    await hitlManager[decision](campaignId, requestId, req.decided_by, req.reason);
    return c.json({ ok: true, request_id: requestId });
  });
}

app.get("/campaigns", (c) =>
  c.json({
    campaigns: [...campaigns].map(([campaign_id, meta]) => ({ campaign_id, ...meta })),
  }),
);

const FENCE_TAIL = /`+$/;
const TRAILING_WS = new RegExp(`[${PY_WHITESPACE_CLASS}]+$`);

/** Try to parse the scoring agent's JSON output into a RankedLeadList dict, else `{raw: text}`. */
export function tryParseLeads(text: string): Record<string, unknown> | null {
  if (!text) return null;
  // Strip markdown code fences if the model returned ```json ... ```
  let cleaned = pyStrip(text);
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[a-z]*\n?/, "");
    cleaned = cleaned.replace(FENCE_TAIL, "").replace(TRAILING_WS, "");
  }
  try {
    return parseRankedLeadList(JSON.parse(cleaned));
  } catch {
    return { raw: text };
  }
}

// ── Browser UI ────────────────────────────────────────────────────────────────

app.get("/", (c) => c.html(HTML_PAGE));
