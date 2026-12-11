// Port of web.py's entry point: LeadFlow browser UI on :8085.
//
// Usage:
//   pnpm web
//   pnpm web -- --host 0.0.0.0 --port 8085
import "@shyftlabs/continuum-runtime";
import "@shyftlabs/continuum-llm-openai/register";
import "../../_shared/providers.ts";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { LogLevel, setupLogging } from "@shyftlabs/continuum-core";
import { app, shutdown, startup } from "./app.ts";
import { LeadFlowConfig } from "./config.ts";

setupLogging({ level: LogLevel.INFO });

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "0.0.0.0" },
    port: { type: "string", default: "8085" },
    model: { type: "string", default: "openai/gpt-4o" },
    "temporal-host": { type: "string", default: "localhost:7233" },
  },
});
const port = Number.parseInt(values.port, 10);

await startup(new LeadFlowConfig({ model: values.model, temporalHost: values["temporal-host"] }));
console.log("LeadFlow UI → http://localhost:%s", port);
const server = serve({ fetch: app.fetch, hostname: values.host, port });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    void shutdown().finally(() => process.exit(0));
  });
}
