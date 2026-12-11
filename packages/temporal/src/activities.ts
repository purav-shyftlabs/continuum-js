// Port of continuum/temporal/activities.py: the two Temporal activities. The worker registers them by
// object key, so the export names are also the activity type names Python workflows call.
import { pyStr } from "@shyftlabs/continuum-core";
import { Context } from "@temporalio/activity";
import {
  type AgentActivityParams,
  AgentActivityResult,
  type AgentResponseLike,
  type AgentRunResponse,
  getAgentRegistry,
  type NotificationParams,
} from "./types/index.js";

/** Seconds between liveness heartbeats; must stay below the workflow's 60 s heartbeat_timeout. */
export const HEARTBEAT_INTERVAL = 15;

/** The camelCase `AgentResponse` fields `AgentActivityResult.fromAgentResponse` reads (snake_case). */
function snake(r: AgentRunResponse): AgentResponseLike {
  const u = r.usage;
  return {
    content: r.content,
    status: r.status,
    structured_output: (r.structuredOutput || null) as Record<string, unknown> | null,
    usage:
      u == null
        ? null
        : {
            prompt_tokens: u.promptTokens,
            completion_tokens: u.completionTokens,
            total_tokens: u.totalTokens,
          },
    agents_used: r.agentsUsed,
    error: r.error,
  };
}

/**
 * Execute ANY registered agent via AgentRunner.
 *
 * Agent-agnostic: looks up agent by name from registry, calls runner.run(). Never throws: a failed
 * run becomes an `error` result, so Temporal does not retry it.
 */
export async function run_agent_activity(
  params: AgentActivityParams,
): Promise<AgentActivityResult> {
  const registry = getAgentRegistry();
  const ctx = Context.current();
  ctx.heartbeat(`Running agent: ${params.agent_name}`);
  // Keep Temporal from timing out the activity during long LLM calls.
  let turn = 0;
  const timer = setInterval(() => {
    turn += 1;
    ctx.heartbeat(`Agent ${params.agent_name} running (turn ~${turn})`);
  }, HEARTBEAT_INTERVAL * 1000);
  try {
    const runner = registry.getRunner();
    const agent = registry.get(params.agent_name);
    const response = await runner.run(agent, params.input, {
      sessionId: params.session_id,
      userId: params.user_id,
      metadata:
        params.metadata && Object.keys(params.metadata).length ? params.metadata : undefined,
      tags: params.tags?.length ? params.tags : undefined,
    });
    return AgentActivityResult.fromAgentResponse(snake(response));
  } catch (e) {
    ctx.log.error("Agent failed", { agent_name: params.agent_name, error: pyStr(e) });
    return {
      content: "",
      status: "error",
      structured_output: null,
      usage: {},
      agents_used: [params.agent_name],
      error: pyStr(e),
    };
  } finally {
    clearInterval(timer);
  }
}

/**
 * Send notification that approval is needed. Delegates to the user-configured notification
 * handler (webhook, Slack, email, custom).
 */
export async function send_notification_activity(params: NotificationParams): Promise<void> {
  const handler = getAgentRegistry().getNotificationHandler();
  if (handler) {
    await handler(params);
  } else {
    Context.current().log.warn("No notification handler configured; approval notification dropped");
  }
}

/** camelCase alias of {@link run_agent_activity}. */
export const runAgentActivity: typeof run_agent_activity = run_agent_activity;
/** camelCase alias of {@link send_notification_activity}. */
export const sendNotificationActivity: typeof send_notification_activity =
  send_notification_activity;
