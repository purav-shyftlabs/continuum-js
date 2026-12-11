// Shared setup for the `temporal` vitest project: one time-skipping test server (downloaded by
// @temporalio/testing on first use) and one workflow bundle per test file.
import { TestWorkflowEnvironment } from "@temporalio/testing";
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  Worker,
  type WorkflowBundleWithSourceMap,
} from "@temporalio/worker";
import type { AgentActivityResult } from "../../src/index.js";

/** The worker bundle entry (07-WP5); @shyftlabs/continuum-core resolves to its built dist. */
export const WORKFLOWS_PATH: string = new URL("../../src/workflows/index.ts", import.meta.url)
  .pathname;

const quiet = { log() {}, trace() {}, debug() {}, info() {}, warn() {}, error: console.error };

export async function bundle(): Promise<WorkflowBundleWithSourceMap> {
  return bundleWorkflowCode({ workflowsPath: WORKFLOWS_PATH, logger: quiet });
}

export function startEnv(): Promise<TestWorkflowEnvironment> {
  try {
    Runtime.install({ logger: new DefaultLogger("WARN") });
  } catch {
    // Already installed in this process.
  }
  return TestWorkflowEnvironment.createTimeSkipping();
}

/** A `run_agent_activity` result with every field present. */
export const agentResult = (content: string, agentsUsed: string[] = []): AgentActivityResult => ({
  content,
  status: "success",
  structured_output: null,
  usage: {},
  agents_used: agentsUsed,
  error: null,
});

/** Run `fn` with a worker on `taskQueue` that serves the bundled workflows and fake activities. */
export async function withWorker<T>(
  env: TestWorkflowEnvironment,
  workflowBundle: WorkflowBundleWithSourceMap,
  taskQueue: string,
  activities: Record<string, (arg: never) => Promise<unknown>>,
  fn: () => Promise<T>,
): Promise<T> {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.namespace ?? "default",
    taskQueue,
    workflowBundle,
    activities,
  });
  return worker.runUntil(fn());
}
