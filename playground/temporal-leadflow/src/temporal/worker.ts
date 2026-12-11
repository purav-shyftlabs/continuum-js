// Port of temporal/worker.py: the LeadFlow Temporal worker.
//
// setupRegistry() -- connects FakeTwilioMCP, builds the ToolExecutor, creates all agents, registers
//                    them in the AgentRegistry and sets a runner factory with all agents pre-loaded
//                    so crm_lookup is available for voice-agent handoffs.
// startWorker()   -- starts the Temporal worker on the configured task queue. The worker serves
//                    @shyftlabs/continuum-temporal's prebuilt workflow bundle; agents run only in activities.
// stopWorker()    -- graceful shutdown.
import { AgentRunner, type BaseAgent, RunnerConfig } from "@shyftlabs/continuum-agent";
import {
  type AgentRegistry,
  getAgentRegistry,
  type TemporalClient,
  WorkerManager,
} from "@shyftlabs/continuum-temporal";
import { MCPUtil, ToolExecutor } from "@shyftlabs/continuum-tools";
import { makeScoringAgent } from "../agents/scoring.ts";
import { makeGoogleMapsAgent, makeLinkedinAgent, makeWebAgent } from "../agents/scrapers.ts";
import { makeCrmLookupAgent, makeVoiceAgent } from "../agents/voice.ts";
import { defaultConfig, type LeadFlowConfig } from "../config.ts";
import { FakeTwilioMCP } from "../tools/mock-twilio.ts";

let workerManager: WorkerManager | null = null;
let twilio: FakeTwilioMCP | null = null;

export async function setupRegistry(config?: LeadFlowConfig | null): Promise<AgentRegistry> {
  const cfg = config ?? defaultConfig;
  const m = cfg.model;

  // Connect mock Twilio and build the ToolExecutor for the voice agent.
  twilio = new FakeTwilioMCP();
  await twilio.connect();
  const voiceTools = await MCPUtil.getFunctionTools(twilio);
  const voiceExecutor = new ToolExecutor({ toolRegistry: new Map([[twilio, null]]) });
  await voiceExecutor.initialize();

  // Build all agents.
  const agents = [
    makeGoogleMapsAgent(m, cfg.leadsPerSource),
    makeLinkedinAgent(m, cfg.leadsPerSource),
    makeWebAgent(m, cfg.leadsPerSource),
    makeScoringAgent(m),
    makeCrmLookupAgent(m),
    makeVoiceAgent(m, voiceExecutor, voiceTools),
  ];
  const allAgents: Record<string, BaseAgent> = Object.fromEntries(agents.map((a) => [a.name, a]));

  // Use the global singleton: run_agent_activity calls getAgentRegistry(), so agents must be in
  // this exact instance, not a separate one.
  const registry = getAgentRegistry();
  registry.registerMany(agents);

  // Runner factory pre-loads all agents so crm_lookup is available for handoffs.
  registry.setRunnerFactory(
    () =>
      new AgentRunner({
        agentRegistry: allAgents,
        config: new RunnerConfig({ defaultMaxTurns: cfg.maxTurns }),
      }),
  );
  return registry;
}

export async function startWorker(
  client: TemporalClient,
  registry: AgentRegistry,
  config?: LeadFlowConfig | null,
): Promise<WorkerManager> {
  const cfg = config ?? defaultConfig;
  const manager = new WorkerManager(client, registry);
  await manager.start(cfg.taskQueue);
  workerManager = manager;
  return manager;
}

export async function stopWorker(): Promise<void> {
  if (workerManager) {
    await workerManager.stop();
    workerManager = null;
  }
  await twilio?.cleanup();
  twilio = null;
}
