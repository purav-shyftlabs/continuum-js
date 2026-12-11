// Phase 4 gate (spec 07 WP6): the Temporal runtime on a REAL local Temporal server. A TS worker
// (WorkerManager) serves AgentWorkflow; run_agent_activity runs the real AgentRunner on the
// Python-recorded agent cassettes; a reviewer answers through HumanInLoopManager:
//   1. a planned approval step (submit_approval signal), after an unauthorized answer is ignored;
//   2. a tool-call approval raised from inside the activity by temporalToolApproval
//      (request_tool_approval signal + get_approval_decision polling).
// Env-gated: set CONTINUUM_TEMPORAL_ADDRESS (e.g. localhost:17633) to a throwaway dev server, e.g.
//   docker run -d --rm --name wp6-temporal-dev -p 17633:7233 temporalio/temporal:1.5.1 \
//     server start-dev --ip 0.0.0.0 --headless
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  getAgentRegistry,
  getTemporalClient,
  HumanInLoopManager,
  resetAgentRegistry,
  resetTemporalClient,
  TemporalConfig,
  temporalToolApproval,
  WorkerManager,
  type WorkflowResult,
} from "../../../packages/temporal/src/index.ts";
import { CASSETTE_DIR, cassette } from "../../../packages/test-utils/src/cassette.ts";
import { type AgentSpec, build, useFetch } from "./agent-e2e-harness.ts";

const ADDRESS = process.env.CONTINUUM_TEMPORAL_ADDRESS;
const QUEUE = `wp6-local-${process.pid}`;
const dir = `${CASSETTE_DIR}/agent`;
const names = (prefix: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.startsWith(prefix))
        .map((f) => f.slice(0, -5))
        .sort()
    : [];
const load = (name: string): AgentSpec =>
  (JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { call: AgentSpec }).call;
const expectedContent = (spec: AgentSpec): unknown =>
  (spec.expected.response as { content?: unknown } | undefined)?.content;
const person = fc.stringMatching(/^[a-z][a-z0-9.]{2,12}$/);

let manager: WorkerManager;
const hitl = (): HumanInLoopManager => new HumanInLoopManager(getTemporalClient());

/** Poll the workflow's pending approvals until `pick` finds one (the activity may still be running). */
async function waitForPending(
  workflowId: string,
  pick: (p: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 300; i++) {
    const found = (await hitl().getPendingApprovals(workflowId)).find(pick);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("no pending approval appeared");
}

/** Register the cassette agent, start AgentWorkflow with `steps`, return the handle and spec. */
async function start(
  name: string,
  steps: (agent: string) => Record<string, unknown>[],
  configure: (agentConfig: object) => void = () => {},
) {
  const spec = load(name);
  const built = await build(spec);
  configure(built.agent.config);
  const fetch = cassette(`agent/${name}`, { mode: "replay" });
  useFetch(fetch);
  resetAgentRegistry();
  getAgentRegistry().register(built.agent);
  getAgentRegistry().setRunnerFactory(() => built.runner);
  const sessionId = await built.sessions.getOrCreateSession(null, spec.user_id);
  const handle = await getTemporalClient().runAgentWorkflow(
    {
      steps: steps(built.agent.name),
      initial_input: spec.input,
      session_id: sessionId,
      user_id: spec.user_id,
    },
    { id: `${name}-${Date.now()}`, taskQueue: QUEUE },
  );
  return { spec, fetch, handle };
}

describe.skipIf(!ADDRESS)("AgentWorkflow on a local Temporal server", () => {
  beforeAll(async () => {
    resetTemporalClient();
    // The GLOBAL client: temporalToolApproval resolves its workflow handle through it.
    // shortcut: TemporalClient.connect() goes through @shyftlabs/continuum-connectors, whose dev copy of
    // @temporalio/client (1.26.0) cannot share a process with the worker's 1.27.0 (both register the
    // same protobuf root). Connect with the temporal package's own SDK copy until the versions match.
    const sdk = createRequire(new URL("../../../packages/temporal/package.json", import.meta.url));
    const { Client, Connection } = (await import(sdk.resolve("@temporalio/client"))) as {
      Client: new (options: { connection: unknown }) => unknown;
      Connection: { connect(options: { address?: string }): Promise<unknown> };
    };
    const client = new Client({ connection: await Connection.connect({ address: ADDRESS }) });
    Object.assign(getTemporalClient(), { _client: client });
    manager = new WorkerManager(getTemporalClient(), getAgentRegistry(), new TemporalConfig());
    await manager.start(QUEUE);
  }, 180_000);

  afterAll(async () => {
    await manager?.stop();
    await getTemporalClient().disconnect();
    resetTemporalClient();
    resetAgentRegistry();
  }, 60_000);

  afterEach(() => useFetch(null));

  it("has cassettes to run", () => {
    expect(names("run-plain-").length).toBeGreaterThan(0);
    expect(names("run-tool-").length).toBeGreaterThan(0);
  });

  for (const name of [...names("run-plain-"), ...names("run-tool-")]) {
    it(`${name}: agent step, then a planned approval answered by an allowed reviewer`, async () => {
      const [reviewer, intruder] = fc.sample(
        fc.uniqueArray(person, { minLength: 2, maxLength: 2 }),
        1,
      )[0] as [string, string];
      const { spec, fetch, handle } = await start(name, (agent) => [
        { type: "agent", agent_name: agent },
        { type: "approval", description: "Send this answer?", approvers: [reviewer] },
      ]);
      const pending = await waitForPending(handle.workflowId, (p) => "step_index" in p);
      expect(pending).toMatchObject({ workflow_id: handle.workflowId, approvers: [reviewer] });
      const requestId = String(pending.request_id);

      // Not on the allow-list: discarded, the request stays pending.
      await hitl().approve(handle.workflowId, requestId, intruder);
      await waitForPending(handle.workflowId, (p) => p.request_id === requestId);
      await hitl().approve(handle.workflowId, requestId, reviewer, "looks right");

      const result = (await handle.result()) as WorkflowResult;
      expect(result.status).toBe("completed");
      expect(result.content).toBe(expectedContent(spec));
      expect(result.step_results.map((s) => s.status)).toEqual(["success"]);
      expect(result.approval_decisions).toMatchObject([
        {
          request_id: requestId,
          decision: "approved",
          decided_by: reviewer,
          reason: "looks right",
        },
      ]);
      expect(fetch.unused()).toBe(0);
    }, 120_000);
  }

  for (const name of names("run-tool-")) {
    it(`${name}: a tool call waits inside the activity for a reviewer's signal`, async () => {
      const reviewer = fc.sample(person, 1)[0] as string;
      // Gate every kit tool behind the Temporal reviewer.
      const { spec, fetch, handle } = await start(
        name,
        (agent) => [{ type: "agent", agent_name: agent }],
        (config) =>
          Object.assign(config, {
            toolApproval: new Set(["kit__*"]),
            approvalHandler: temporalToolApproval({ approvers: [reviewer], pollInterval: 0.1 }),
            approvalTimeout: 60,
          }),
      );
      const pending = await waitForPending(handle.workflowId, (p) =>
        String(p.request_id).startsWith("tool-"),
      );
      expect(pending).toMatchObject({ workflow_id: handle.workflowId, approvers: [reviewer] });
      expect(String(pending.description)).toMatch(/^kit__/);
      await hitl().approve(handle.workflowId, String(pending.request_id), reviewer);

      const result = (await handle.result()) as WorkflowResult;
      expect(result.status).toBe("completed");
      expect(result.content).toBe(expectedContent(spec));
      expect(fetch.unused()).toBe(0);
    }, 120_000);
  }
});
