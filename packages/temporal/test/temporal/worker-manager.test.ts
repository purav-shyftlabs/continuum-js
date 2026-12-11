// TS-only (spec 07 WP6): WorkerManager start/stop are idempotent and the started worker serves the
// built-in workflows, the built-in activities (reading the agent registry) and custom ones, under
// the time-skipping test server.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogger, Handler, type LogRecord } from "@shyftlabs/continuum-core";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getAgentRegistry,
  resetAgentRegistry,
  TemporalClient,
  TemporalConfig,
  WorkerManager,
  type WorkflowResult,
} from "../../src/index.js";
import { startEnv } from "./env.js";

let env: TestWorkflowEnvironment;
let dir: string;

class Collect extends Handler {
  messages: string[] = [];
  emit(r: LogRecord): void {
    this.messages.push(r.getMessage());
  }
}

beforeAll(async () => {
  env = await startEnv();
  dir = mkdtempSync(join(tmpdir(), "wp6-custom-"));
}, 120_000);

afterAll(async () => {
  await env?.teardown();
  rmSync(dir, { recursive: true, force: true });
  resetAgentRegistry();
});

function connectedClient(): TemporalClient {
  const tc = new TemporalClient(new TemporalConfig());
  vi.spyOn(tc, "rawClient", "get").mockReturnValue(env.client);
  return tc;
}

describe("WorkerManager", () => {
  it("start and stop are idempotent; the worker runs built-in and custom workflows", async () => {
    const logs = new Collect();
    getLogger("continuum.temporal.worker").addHandler(logs);
    resetAgentRegistry();
    getAgentRegistry().register({ name: "echo" });
    getAgentRegistry().setRunnerFactory(() => ({
      run: async (agent, input) => ({ content: `${agent.name}:${input}`, status: "success" }),
    }));
    const custom = join(dir, "custom.ts");
    writeFileSync(
      custom,
      [
        'import { proxyActivities } from "@temporalio/workflow";',
        "const { shout } = proxyActivities<{ shout(s: string): Promise<string> }>({",
        '  startToCloseTimeout: "10s",',
        "});",
        "export async function ShoutWorkflow(s: string): Promise<string> {",
        "  return shout(s);",
        "}",
        "",
      ].join("\n"),
    );

    const manager = new WorkerManager(connectedClient(), getAgentRegistry(), new TemporalConfig());
    manager.registerWorkflowsModule(custom);
    manager.registerActivity("shout", async (s: string) => s.toUpperCase());
    await manager.stop(); // not running: a no-op
    await manager.start("wp6-wm");
    try {
      expect(manager.isRunning).toBe(true);
      await manager.start("wp6-wm"); // running: warns and returns
      expect(logs.messages).toEqual([
        "Temporal worker started on queue 'wp6-wm' (5 workflows, 3 activities)",
        "Worker already running",
      ]);

      const input = `hi-${Date.now()}`;
      const result = (await env.client.workflow.execute("AgentWorkflow", {
        args: [{ steps: [{ type: "agent", agent_name: "echo" }], initial_input: input }],
        workflowId: `wp6-wm-agent-${Date.now()}`,
        taskQueue: "wp6-wm",
      })) as WorkflowResult;
      expect(result.status).toBe("completed");
      expect(result.content).toBe(`echo:${input}`);

      const shouted = await env.client.workflow.execute("ShoutWorkflow", {
        args: [input],
        workflowId: `wp6-wm-custom-${Date.now()}`,
        taskQueue: "wp6-wm",
      });
      expect(shouted).toBe(input.toUpperCase());
    } finally {
      await manager.stop();
      getLogger("continuum.temporal.worker").removeHandler(logs);
    }
    expect(manager.isRunning).toBe(false);
    expect(logs.messages.at(-1)).toBe("Temporal worker stopped");
    await manager.stop(); // stopped: a no-op
  }, 180_000);
});
