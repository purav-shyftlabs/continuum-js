// Ported from playground/data-label-clinic/approval_temporal.py: AP6, the durable approval route,
// end to end (security finding F7).
//
// `CLINIC_APPROVAL=ask` holds an HTTP request open, so the reviewer has to be watching; `queue`
// lets them answer whenever, but the turn ENDS and the user asks again. This is the third shape:
// the turn BLOCKS IN PLACE inside a Temporal activity and resumes when answered, so work before the
// gate is not repeated. It needs a workflow, which web.ts does not run, hence this driver.
//
//   continuum up full                            # Temporal on :7233, UI on :8233
//   pnpm server ; pnpm pharmacy                  # two more terminals
//   pnpm approval-temporal --auto approve        # scripted, both paths
//   pnpm approval-temporal --auto deny
//   pnpm approval-temporal                       # answer it yourself
//
// Unanswered, it waits. Answer from the Temporal UI at localhost:8233 by sending a
// `submit_approval` signal; the request id is printed.
//
// The mode must be set BEFORE the agent is built, so this module sets CLINIC_APPROVAL first.
import "@shyftlabs/continuum-llm-openai/register";
import "../../_shared/providers.ts";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  ApprovalDecision,
  getAgentRegistry,
  getTemporalClient,
  getWorkerManager,
  WorkflowInput,
  type WorkflowResult,
} from "@shyftlabs/continuum-temporal";
import { ClinicAgent } from "./agent.ts";
import { APPROVAL_TOOL, ClinicConfig } from "./config.ts";

const TASK_QUEUE = "clinic-f7-approval";
const QUESTION = "Check for interactions between metformin and lisinopril.";

type Handle = Awaited<ReturnType<ReturnType<typeof getTemporalClient>["startWorkflow"]>>;

/** Poll the workflow until the tool approval shows up, or give up. */
async function awaitPrompt(handle: Handle, timeout = 180): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeout * 1000;
  while (Date.now() < deadline) {
    const pending = (await handle.query("get_pending_approvals")) as Record<string, unknown>[];
    if (pending.length) return pending[0] as Record<string, unknown>;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(
    `no approval request appeared. The model may not have called the gated tool (${APPROVAL_TOOL}) — check that both MCP servers are running.`,
  );
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  process.env.CLINIC_APPROVAL ??= "temporal";
  const { values: args } = parseArgs({
    args: argv,
    options: {
      auto: { type: "string" },
      reviewer: { type: "string", default: "tom" },
      question: { type: "string", default: QUESTION },
    },
  });
  if (args.auto !== undefined && !["approve", "deny"].includes(args.auto)) {
    console.error("approval-temporal: error: --auto must be 'approve' or 'deny'");
    return 2;
  }
  const host = process.env.TEMPORAL_HOST ?? "localhost:7233";

  // temporalToolApproval() resolves its handle through the GLOBAL client; a worker connects its
  // OWN. Without this every approval defers with "Not connected to Temporal server".
  const client = getTemporalClient();
  await client.connect(host);
  console.log(`connected to temporal at ${host}`);

  const clinic = new ClinicAgent(new ClinicConfig());
  await clinic.initialize();
  if (!clinic._agent.config.toolApproval.has(APPROVAL_TOOL)) {
    console.error(`ERROR: ${APPROVAL_TOOL} is not declared for approval`);
    return 1;
  }
  console.log(`gated tool: ${APPROVAL_TOOL}`);

  const registry = getAgentRegistry();
  registry.register(clinic._agent);
  registry.setRunnerFactory(() => clinic._runner);
  // WorkerManager.start registers AgentWorkflow and the built-in activities itself.
  const worker = getWorkerManager(client, registry);
  await worker.start(TASK_QUEUE);
  console.log(`worker up on ${TASK_QUEUE}`);

  const workflowId = `f7-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  try {
    const handle = await client.startWorkflow(
      "AgentWorkflow",
      WorkflowInput.parse({
        steps: [{ type: "agent", agent_name: clinic._agent.name, timeout: 900 }],
        initial_input: args.question,
        user_id: "ap6",
      }),
      { id: workflowId, taskQueue: TASK_QUEUE },
    );
    console.log(`workflow: ${workflowId}\n`);

    const prompt = await awaitPrompt(handle);
    console.log("PROMPT");
    console.log(`  request_id: ${prompt.request_id}`);
    console.log(`  tool:       ${prompt.description}`);
    console.log(`  arguments:  ${prompt.context}`);
    console.log();

    if (args.auto !== undefined) {
      const decision = args.auto === "approve" ? "approved" : "rejected";
      await handle.signal(
        "submit_approval",
        ApprovalDecision.parse({
          request_id: prompt.request_id,
          decision,
          decided_by: args.reviewer,
        }),
      );
      console.log(`${decision.toUpperCase()} by ${args.reviewer}`);
    } else {
      console.log("waiting for a reviewer. Answer it with submit_approval —");
      console.log("  from the Temporal UI at http://localhost:8233, with the input:");
      console.log(
        `  {"request_id": "${prompt.request_id}", "decision": "approved", "decided_by": "you"}`,
      );
      console.log();
    }

    const result = (await handle.result()) as WorkflowResult;
    console.log(`\nstatus:  ${result.status}`);
    console.log(`answer:  ${[...(result.content ?? "").trim()].slice(0, 400).join("")}`);
    // ONE run, one workflow, answered mid-flight: the turn resumed in place.
    for (const d of result.approval_decisions) {
      console.log(`decision: ${d.request_id} ${d.decision} by ${d.decided_by}`);
    }
    return 0;
  } finally {
    await worker.stop();
    await clinic.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Exit explicitly: open shared Redis/Temporal sockets would keep the event loop alive.
  process.exit(await main());
}
