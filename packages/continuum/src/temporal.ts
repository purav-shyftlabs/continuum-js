// `shyftlabs-continuum/temporal`: the Temporal block of the Python root (`from continuum.temporal
// import ...`), including the runtime names the main entry leaves out (`TemporalClient`,
// `WorkerManager`, `HumanInLoopManager`, `AgentWorkflow`, `runAgentActivity`, `getTemporalClient`,
// `getWorkerManager`). Needs the optional `@temporalio/*` peers, as Python needs the `temporal` extra.
export * from "@shyftlabs/continuum-temporal";
