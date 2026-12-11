// Port of temporal/campaign.py: build the LeadFlow WorkflowInput, the declarative step list fed to
// AgentWorkflow.
//
// Steps:
//   1. ParallelStep  -- 3 scrapers run concurrently
//   2. AgentStep     -- scoring-agent (outputSchema RankedLeadList)
//   3. ApprovalStep  -- blocks until the UI sends /approve or /reject
//   4. AgentStep     -- voice-agent (mock Twilio + crm_lookup handoff)
import {
  AgentStep,
  ApprovalStep,
  ParallelStep,
  WorkflowInput,
} from "@shyftlabs/continuum-temporal/types";
import { defaultConfig, type LeadFlowConfig } from "../config.ts";

export function buildWorkflowInput(
  niche: string,
  location: string,
  campaignId: string,
  config?: LeadFlowConfig | null,
): WorkflowInput {
  const cfg = config ?? defaultConfig;
  const initial =
    `Find ${cfg.leadsPerSource} leads per source for: ${niche} in ${location}. ` +
    "Return realistic fictional business data as instructed.";

  const scrapeStep = ParallelStep.parse({
    agents: [
      { agent_name: "google-maps-agent", timeout: 120, retries: 2 },
      { agent_name: "linkedin-agent", timeout: 120, retries: 2 },
      { agent_name: "web-agent", timeout: 120, retries: 2 },
    ],
    merge_strategy: "concatenate",
  });

  const scoreStep = AgentStep.parse({
    agent_name: "scoring-agent",
    timeout: 180,
    retries: 2,
    metadata: { campaign_id: campaignId, niche, location },
  });

  const approvalStep = ApprovalStep.parse({
    description:
      `Review the scored lead list for '${niche}' in '${location}'. ` +
      "Approve to begin voice outreach, or reject to cancel the campaign.",
    approvers: cfg.approvers,
    timeout: cfg.approvalTimeout,
  });

  const voiceStep = AgentStep.parse({
    agent_name: "voice-agent",
    timeout: 300,
    retries: 1,
    metadata: { campaign_id: campaignId },
  });

  return WorkflowInput.parse({
    steps: [scrapeStep, scoreStep, approvalStep, voiceStep],
    initial_input: initial,
    session_id: campaignId,
    user_id: "leadflow",
    metadata: { niche, location, campaign_id: campaignId },
  });
}
