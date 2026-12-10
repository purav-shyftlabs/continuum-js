// Port of continuum/temporal/workflows/sequential_workflow.py: run named agents in order, passing
// the output along, with optional approval gates between steps.
import { setHandler } from "@temporalio/workflow";
import { z } from "zod";
import { AgentActivityParams, AgentActivityResult, WorkflowResult } from "../types/models.js";
import { ApprovalGateState } from "./approval-gate-state.js";
import {
  cancelWorkflowSignal,
  getPendingApprovalsQuery,
  getStatusQuery,
  submitApprovalSignal,
} from "./defs.js";
import { temporalRuntime } from "./runtime.js";

/** Input for the sequential workflow. */
export interface SequentialWorkflowInput {
  agent_names: string[];
  initial_input: string;
  session_id: string | null;
  user_id: string | null;
  approval_between_steps: boolean;
  approval_timeout: number;
}
export const SequentialWorkflowInput: z.ZodType<SequentialWorkflowInput, z.ZodTypeDef, unknown> =
  z.object({
    agent_names: z.array(z.string()),
    initial_input: z.string(),
    session_id: z.string().nullable().default(null),
    user_id: z.string().nullable().default(null),
    approval_between_steps: z.boolean().default(false),
    approval_timeout: z.number().int().default(86400),
  });

/** State and logic of SequentialAgentWorkflow. */
export class SequentialWorkflowState extends ApprovalGateState {
  getStatus(): Record<string, unknown> {
    return { status: this.status, completed_steps: this.stepResults.length };
  }

  async run(input: SequentialWorkflowInput): Promise<WorkflowResult> {
    let lastOutput = input.initial_input;

    for (const [i, agentName] of input.agent_names.entries()) {
      if (this.cancelled) {
        return WorkflowResult.parse({
          status: "cancelled",
          content: lastOutput,
          step_results: this.stepResults,
        });
      }
      if (input.approval_between_steps && i > 0) {
        const approved = await this.waitForApproval(
          "seq-approval",
          i,
          `Approve before running ${agentName}`,
          lastOutput,
          input.approval_timeout,
        );
        if (!approved) {
          return WorkflowResult.parse({
            status: "rejected",
            content: lastOutput,
            step_results: this.stepResults,
            approval_decisions: this.approvalDecisions,
          });
        }
      }

      const raw = await this.rt.executeActivity(
        "run_agent_activity",
        AgentActivityParams.parse({
          agent_name: agentName,
          input: lastOutput,
          session_id: input.session_id,
          user_id: input.user_id,
        }),
        {
          startToCloseTimeout: 300_000,
          retry: {
            maximumAttempts: 3,
            initialInterval: "1s",
            backoffCoefficient: 2.0,
            maximumInterval: "60s",
          },
          heartbeatTimeout: "60s",
        },
      );
      const result = AgentActivityResult.parse(raw);
      this.stepResults.push(result);
      if (result.content) lastOutput = result.content;
    }

    // Python leaves `_status` unchanged here (no "completed").
    return WorkflowResult.parse({
      status: "completed",
      content: lastOutput,
      step_results: this.stepResults,
      approval_decisions: this.approvalDecisions,
    });
  }
}

/** Runs registered agents sequentially, passing output between them. */
export async function SequentialAgentWorkflow(
  input: SequentialWorkflowInput,
): Promise<WorkflowResult> {
  const s = new SequentialWorkflowState(temporalRuntime());
  setHandler(submitApprovalSignal, (d) => s.submitApproval(d));
  setHandler(cancelWorkflowSignal, () => s.cancelWorkflow());
  setHandler(getStatusQuery, () => s.getStatus());
  setHandler(getPendingApprovalsQuery, () => s.getPendingApprovals());
  return s.run(SequentialWorkflowInput.parse(input));
}
