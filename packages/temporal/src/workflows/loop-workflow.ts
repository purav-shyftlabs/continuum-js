// Port of continuum/temporal/workflows/loop_workflow.py: run one agent repeatedly until its output
// contains the termination phrase or max_iterations is reached, with optional approval per iteration.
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

/** Input for the loop workflow. */
export interface LoopWorkflowInput {
  agent_name: string;
  initial_input: string;
  max_iterations: number;
  termination_phrase: string;
  session_id: string | null;
  user_id: string | null;
  approval_per_iteration: boolean;
  approval_timeout: number;
}
export const LoopWorkflowInput: z.ZodType<LoopWorkflowInput, z.ZodTypeDef, unknown> = z.object({
  agent_name: z.string(),
  initial_input: z.string(),
  max_iterations: z.number().int().default(10),
  termination_phrase: z.string().default("COMPLETE"),
  session_id: z.string().nullable().default(null),
  user_id: z.string().nullable().default(null),
  approval_per_iteration: z.boolean().default(false),
  approval_timeout: z.number().int().default(86400),
});

/** State and logic of LoopAgentWorkflow. */
export class LoopWorkflowState extends ApprovalGateState {
  iteration = 0;

  getStatus(): Record<string, unknown> {
    return {
      status: this.status,
      iteration: this.iteration,
      completed_steps: this.stepResults.length,
    };
  }

  async run(input: LoopWorkflowInput): Promise<WorkflowResult> {
    let lastOutput = input.initial_input;
    const phrase = input.termination_phrase.toLowerCase();

    for (let iteration = 0; iteration < input.max_iterations; iteration++) {
      if (this.cancelled) {
        return WorkflowResult.parse({
          status: "cancelled",
          content: lastOutput,
          step_results: this.stepResults,
        });
      }
      this.iteration = iteration + 1;

      if (input.approval_per_iteration && iteration > 0) {
        const approved = await this.waitForApproval(
          "loop-approval",
          iteration,
          `Approve iteration ${iteration + 1} of ${input.agent_name}`,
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
          agent_name: input.agent_name,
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

      // Case-insensitive substring check (JS toLowerCase differs from str.lower for a few letters).
      if ((result.content || "").toLowerCase().includes(phrase)) break;
    }

    this.status = "completed";
    return WorkflowResult.parse({
      status: "completed",
      content: lastOutput,
      step_results: this.stepResults,
      approval_decisions: this.approvalDecisions,
    });
  }
}

/** Runs a single agent repeatedly until the termination condition. */
export async function LoopAgentWorkflow(input: LoopWorkflowInput): Promise<WorkflowResult> {
  const s = new LoopWorkflowState(temporalRuntime());
  setHandler(submitApprovalSignal, (d) => s.submitApproval(d));
  setHandler(cancelWorkflowSignal, () => s.cancelWorkflow());
  setHandler(getStatusQuery, () => s.getStatus());
  setHandler(getPendingApprovalsQuery, () => s.getPendingApprovals());
  return s.run(LoopWorkflowInput.parse(input));
}
