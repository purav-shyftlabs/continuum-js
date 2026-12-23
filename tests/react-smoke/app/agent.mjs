// The agents and request handling shared by every server in this smoke (Express, NestJS, Bun,
// Deno): runStream for `{ input }`, resumeStream for `{ runId, decisions }` (a paused run's state
// stays here, keyed by its run id), a session-bound run for `{ session, user, agent }`, and the
// structured-output planner at /api/plan. `send(events, options)` is the server's SSE writer.
// The root import starts the container and registers OpenAI, Redis sessions and mem0.
import "shyftlabs-continuum-ts";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentRunner,
  BaseAgent,
  Handoff,
  MemoryScope,
} from "shyftlabs-continuum-ts/agent";
import { defineOutputSchema } from "shyftlabs-continuum-ts/llm";
import { MemoryClient } from "shyftlabs-continuum-ts/memory";
import { bindPrincipal, SessionClient } from "shyftlabs-continuum-ts/session";
import {
  functionTool,
  MCPServerFunction,
  ToolApprovalDecision,
  ToolExecutor,
} from "shyftlabs-continuum-ts/tools";
import { z } from "zod";

const tools = new MCPServerFunction("ops", [
  functionTool((a) => JSON.stringify({ sent: a.text }), {
    name: "send",
    description: "Send a message.",
    schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  }),
  functionTool((a) => JSON.stringify({ found: a.query }), {
    name: "lookup",
    description: "Look something up.",
    schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  }),
]);
const executor = new ToolExecutor({ toolRegistry: new Map([[tools, null]]) });
await executor.initialize();
const definitions = executor.getToolDefinitions();
const agent = new BaseAgent({
  name: "assistant",
  instructions: "Be brief.",
  model: "gpt-4o-mini",
  mcpServers: [tools],
  toolExecutor: executor,
  tools: definitions,
  reasoningEffort: "low",
  handoffs: [new Handoff({ targetAgent: "billing", description: "Billing questions" })],
  config: new AgentConfig({
    toolApproval: ["ops__send"],
    approvalHandler: async () => new ToolApprovalDecision({ approved: false, deferred: true }),
    interruptOnDefer: true,
  }),
});
const billing = new BaseAgent({ name: "billing", instructions: "Bill.", model: "gpt-4o-mini" });
const planner = new BaseAgent({
  name: "planner",
  instructions: "Plan.",
  model: "gpt-4o-mini",
  outputSchema: defineOutputSchema(
    "Plan",
    z.object({ intent: z.string(), steps: z.array(z.string()) }),
  ),
});
const rememberer = new BaseAgent({
  name: "rememberer",
  instructions: "Remember the user.",
  model: "gpt-4o-mini",
  memoryConfig: new AgentMemoryConfig({
    searchMemories: true,
    storeMemories: true,
    searchScope: MemoryScope.USER,
    storeScope: MemoryScope.USER,
  }),
});
const runner = new AgentRunner();
runner.registerAgent(billing);
const paused = new Map();

/** Answer one POST: `send` streams the events, `notFound` answers an unknown paused run. */
export async function respond(path, body, send, notFound) {
  if (path === "/api/plan") return send(runner.runStream(planner, "plan a purchase"));
  const { input, runId, decisions, session, user, agent: which } = body;
  if (session) {
    // A session is owned by its user: bind the principal around everything that touches it.
    return bindPrincipal(user, async () => {
      const sessionId = await new SessionClient().getOrCreateSession(session, user, null);
      const target = which === "memory" ? rememberer : agent;
      return send(runner.runStream(target, input, { sessionId, userId: user }));
    });
  }
  const state = runId ? paused.get(runId) : undefined;
  if (runId && !state) return notFound();
  if (runId) paused.delete(runId);
  const events = state
    ? runner.resumeStream(agent, state, decisions)
    : runner.runStream(agent, input);
  return send(events, { onPause: (s) => paused.set(s.run_id, s) });
}

/** mem0 creates its Qdrant collections on first use: do it before taking requests. */
export async function warmUp() {
  if (process.env.MEMORY_ENABLED === "true")
    await new MemoryClient().search("warm-up", { userId: "warm-up" });
}

export const DIST = new URL("dist/", import.meta.url);
