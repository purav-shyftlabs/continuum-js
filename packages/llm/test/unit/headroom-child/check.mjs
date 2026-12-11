// Child process of headroom-one-instance.test.ts, ESM side: loads the built packages with import.
import { createRequire } from "node:module";

const { runCheck } = createRequire(import.meta.url)("./run-check.cjs");

runCheck(process.argv[2], async () => ({
  headroom: await import("@shyftlabs/continuum-headroom"),
  llm: await import("@shyftlabs/continuum-llm"),
}));
