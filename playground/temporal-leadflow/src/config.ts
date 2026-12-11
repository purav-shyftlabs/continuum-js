// Port of playground/temporal-leadflow/config.py. The .env loading half lives in
// ../../_shared/load-env.ts (loaded with `node --import`).

/** The constructor fields of {@link LeadFlowConfig}. */
export type LeadFlowConfigInit = Partial<Omit<LeadFlowConfig, "voiceMaxTurns">>;

/** Settings of one LeadFlow app or campaign. */
export class LeadFlowConfig {
  model = "gpt-4o-mini";
  maxTurns = 8;
  leadsPerSource = 5;

  // How many ranked leads reach voice outreach. Three scrapers x leadsPerSource is more than a demo
  // needs to call, and every extra lead costs the voice agent turns -- see voiceMaxTurns.
  outreachLeads = 5;

  temporalHost = "localhost:7233";
  temporalNamespace = "default";
  taskQueue = "leadflow";
  enableTracing = true;
  approvalTimeout = 86400; // 24h
  // Who is allowed to approve/reject the lead-review gate. A non-empty list activates approver
  // authorization in AgentWorkflow; only these decided_by values are honored, everyone else is
  // ignored + audited.
  approvers: string[] = ["user"];

  constructor(init: LeadFlowConfigInit = {}) {
    for (const [k, v] of Object.entries(init)) if (v !== undefined) Object.assign(this, { [k]: v });
  }

  /**
   * Turn budget for the voice agent, derived from the lead count.
   *
   * Per lead the agent spends: check_availability, handoff to crm_lookup, call_lead, and -- for the
   * no_answer/voicemail outcomes -- leave_voicemail. That is 4, plus one turn for the closing
   * per-lead summary and one of slack.
   *
   * Derived rather than hardcoded because the two were previously independent: 10 leads met a
   * max_turns of 20 and the campaign died mid-lead with MaxTurnsExceededError, losing the summary
   * for the calls it had completed.
   */
  get voiceMaxTurns(): number {
    return 4 * this.outreachLeads + 2;
  }
}

export const defaultConfig: LeadFlowConfig = new LeadFlowConfig();
