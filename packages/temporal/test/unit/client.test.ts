// Ported from tests/unit/test_connector_temporal.py @ continuum 2.1.0 (fa2f7de)
// TestTemporalClientDelegates (07-WP6; the rest of the file is in packages/connectors), plus TS-only
// checks of the TemporalClient defaults: workflow id format, queue, execution timeout, signal args.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  const handle = { signal: vi.fn(), query: vi.fn(), cancel: vi.fn(), result: vi.fn() };
  const client = {
    workflow: { start: vi.fn(async () => handle), getHandle: vi.fn(() => handle) },
    connection: { close: vi.fn(async () => {}) },
  };
  const connect = vi.fn(async () => client);
  const configs: unknown[] = [];
  return { handle, client, connect, configs };
});
// The connector owns the Temporal connection (its own tests cover Client.connect); TemporalClient
// must go through it.
vi.mock("@shyftlabs/continuum-connectors/temporal", () => ({
  TemporalConnector: class {
    constructor(config: unknown) {
      sdk.configs.push(config);
    }
    connect = sdk.connect;
  },
}));

import {
  getTemporalClient,
  resetTemporalClient,
  TemporalClient,
  TemporalConfig,
  TemporalConnectionError,
} from "../../src/index.js";

afterEach(() => resetTemporalClient());

const connected = async (config: Partial<TemporalConfig> = {}): Promise<TemporalClient> => {
  const tc = new TemporalClient(new TemporalConfig({ enabled: true, ...config }));
  await tc.connect();
  return tc;
};

describe("TestTemporalClientDelegates", () => {
  it("test_client_connect_uses_connector", async () => {
    const tc = new TemporalClient(new TemporalConfig({ enabled: true, host: "localhost:7233" }));
    await tc.connect();
    expect(tc.isConnected).toBe(true);
    expect(tc.rawClient).toBe(sdk.client);
    expect(sdk.configs.at(-1)).toMatchObject({ enabled: true, host: "localhost:7233" });
    expect(sdk.connect).toHaveBeenLastCalledWith(undefined, undefined);
  });
});

describe("TemporalClient", () => {
  it("rawClient before connect throws TemporalConnectionError", () => {
    const tc = new TemporalClient(new TemporalConfig());
    expect(tc.isConnected).toBe(false);
    expect(() => tc.rawClient).toThrow(TemporalConnectionError);
    expect(() => tc.rawClient).toThrow("Not connected to Temporal server");
  });

  it("startWorkflow defaults: workflow-<16 hex> id, configured queue and execution timeout", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z][a-z-]{0,20}$/),
        fc.integer({ min: 1, max: 10 ** 7 }),
        fc.jsonValue(),
        async (queue, timeout, arg) => {
          const tc = await connected({ task_queue: queue, workflow_execution_timeout: timeout });
          sdk.client.workflow.start.mockClear();
          await tc.runAgentWorkflow(arg);
          const [type, opts] = sdk.client.workflow.start.mock.calls[0] as unknown as [
            string,
            Record<string, unknown>,
          ];
          expect(type).toBe("AgentWorkflow");
          expect(opts.workflowId).toMatch(/^workflow-[0-9a-f]{16}$/);
          expect(opts).toMatchObject({
            args: [arg],
            taskQueue: queue,
            workflowExecutionTimeout: timeout * 1000,
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("startWorkflow honours explicit id, queue, timeout and passes extra options through", async () => {
    const tc = await connected();
    sdk.client.workflow.start.mockClear();
    await tc.startWorkflow(
      "SequentialAgentWorkflow",
      { a: 1 },
      {
        id: "my-id",
        taskQueue: "q",
        executionTimeout: "1h",
        memo: { k: "v" },
      },
    );
    expect(sdk.client.workflow.start).toHaveBeenCalledWith("SequentialAgentWorkflow", {
      memo: { k: "v" },
      args: [{ a: 1 }],
      workflowId: "my-id",
      taskQueue: "q",
      workflowExecutionTimeout: "1h",
    });
  });

  it("signalWorkflow sends an explicit null but no arg when omitted", async () => {
    const tc = await connected();
    sdk.handle.signal.mockClear();
    await tc.signalWorkflow("wf", "cancel_workflow");
    await tc.signalWorkflow("wf", "inject_input", null);
    expect(sdk.handle.signal.mock.calls).toEqual([["cancel_workflow"], ["inject_input", null]]);
  });

  it("disconnect closes the connection and forgets the client", async () => {
    const tc = await connected();
    await tc.disconnect();
    expect(sdk.client.connection.close).toHaveBeenCalled();
    expect(tc.isConnected).toBe(false);
    await tc.disconnect(); // idempotent
  });

  it("getTemporalClient is a singleton until reset", () => {
    const a = getTemporalClient();
    expect(getTemporalClient()).toBe(a);
    resetTemporalClient();
    expect(getTemporalClient()).not.toBe(a);
  });
});
