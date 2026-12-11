// Port of continuum/temporal/workflows/parallel_workflow.py: run named agents concurrently on the
// same input and merge their outputs.
import { pyRepr, pyReprStr } from "@shyftlabs/continuum-core";
import { setHandler } from "@temporalio/workflow";
import { z } from "zod";
import { AgentActivityParams, AgentActivityResult, WorkflowResult } from "../types/models.js";
import { cancelWorkflowSignal, getStatusQuery } from "./defs.js";
import { NO_RUNTIME, temporalRuntime, type WorkflowRuntime } from "./runtime.js";

/** Input for the parallel workflow. */
export interface ParallelWorkflowInput {
  agent_names: string[];
  initial_input: string;
  session_id: string | null;
  user_id: string | null;
  merge_strategy: string;
  timeout_per_agent: number;
}
export const ParallelWorkflowInput: z.ZodType<ParallelWorkflowInput, z.ZodTypeDef, unknown> =
  z.object({
    agent_names: z.array(z.string()),
    initial_input: z.string(),
    session_id: z.string().nullable().default(null),
    user_id: z.string().nullable().default(null),
    merge_strategy: z.string().default("concatenate"),
    timeout_per_agent: z.number().int().default(300),
  });

/**
 * The merged `content`: `first_success` (first non-error content, else ""), `structured` (Python
 * `str(dict)` keyed by agent name) or the non-empty contents joined by blank lines.
 */
export function mergeAgentOutputs(
  agentNames: readonly string[],
  strategy: string,
  results: readonly AgentActivityResult[],
): string {
  if (strategy === "first_success") return results.find((r) => r.status !== "error")?.content ?? "";
  if (strategy === "structured") {
    // parity: quirk (h), a dict repr, and a repeated name overwrites (keeping its first position).
    const parts = new Map<string, string>();
    results.forEach((r, i) => {
      parts.set(agentNames[i] ?? `agent-${i}`, r.content);
    });
    return `{${[...parts].map(([k, v]) => `${pyReprStr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  }
  return results
    .map((r) => r.content)
    .filter(Boolean)
    .join("\n\n");
}

/** State and logic of ParallelAgentWorkflow. */
export class ParallelWorkflowState {
  status = "running";
  /** Set by `cancel_workflow`, never read (Python parity). */
  cancelled = false;
  private readonly rt: WorkflowRuntime;

  constructor(runtime: Partial<WorkflowRuntime> = {}) {
    this.rt = { ...NO_RUNTIME, ...runtime };
  }

  cancelWorkflow(): void {
    this.cancelled = true;
  }

  getStatus(): Record<string, unknown> {
    return { status: this.status };
  }

  async run(input: ParallelWorkflowInput): Promise<WorkflowResult> {
    const raw = await Promise.all(
      input.agent_names.map((agentName) =>
        this.rt.executeActivity(
          "run_agent_activity",
          AgentActivityParams.parse({
            agent_name: agentName,
            input: input.initial_input,
            session_id: input.session_id,
            user_id: input.user_id,
          }),
          {
            startToCloseTimeout: input.timeout_per_agent * 1000,
            retry: {
              maximumAttempts: 3,
              initialInterval: "1s",
              backoffCoefficient: 2.0,
              maximumInterval: "60s",
            },
            heartbeatTimeout: "60s",
          },
        ),
      ),
    );
    const results = raw.map((r) => AgentActivityResult.parse(r));

    const content = mergeAgentOutputs(input.agent_names, input.merge_strategy, results);
    this.status = "completed";
    return WorkflowResult.parse({ status: "completed", content, step_results: results });
  }
}

/** Runs registered agents concurrently and merges results. */
export async function ParallelAgentWorkflow(input: ParallelWorkflowInput): Promise<WorkflowResult> {
  const s = new ParallelWorkflowState(temporalRuntime());
  setHandler(cancelWorkflowSignal, () => s.cancelWorkflow());
  setHandler(getStatusQuery, () => s.getStatus());
  return s.run(ParallelWorkflowInput.parse(input));
}
