// scripts conformance (spec 08 §8.1): the TS ports of scripts/ print what the Python scripts print for
// the same inputs (fixtures from conformance/generators/python/generate_scripts.py).
import { vi } from "vitest";
import type { Runner } from "../../../scripts/check-structured-output.ts";
import { defineArea } from "./cases.js";

type Main = (argv: string[]) => Promise<number>;

/** stdout (console.log) of `fn`, then `<exit N>`, as the fixtures record it. */
async function stdoutOf(fn: () => Promise<number>): Promise<string> {
  let out = "";
  vi.spyOn(console, "log").mockImplementation((...a) => {
    out += `${a.join(" ")}\n`;
  });
  // SDK logging is not part of the compared output (Python logs to stdout, scrubbed there).
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const code = await fn();
    return `${out}<exit ${code}>`;
  } finally {
    vi.restoreAllMocks();
  }
}

/** Only the case's variables, as the generator's clean subprocess environment. */
function cleanEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    PATH: "/usr/bin:/bin",
    LOG_LEVEL: "CRITICAL",
    ...env,
  })) {
    vi.stubEnv(key, value);
  }
}

/** A fresh copy of a script and the SDK under it, so settings and singletons see this case's env. */
async function freshMain(script: string): Promise<Main> {
  vi.resetModules();
  return ((await import(`../../../scripts/${script}.ts`)) as { main: Main }).main;
}

type Raise = { raise: { type: string; message: string } };
type Scenario = {
  model: string;
  run: Raise | { content: string | null; structured: unknown };
  stream: Raise | { deltas: string[]; key: string; structured: unknown };
};

const thrown = ({ raise }: Raise): Error =>
  Object.assign(new Error(raise.message), { name: raise.type });

/** The generator's StubRunner: replays one scripted scenario. */
function stubRunner(s: Scenario): Runner {
  return {
    run: async () => {
      if ("raise" in s.run) throw thrown(s.run);
      return { content: s.run.content, structuredOutput: s.run.structured };
    },
    runStream: async function* () {
      if ("raise" in s.stream) throw thrown(s.stream);
      for (const delta of s.stream.deltas) yield { type: "content_delta", data: { delta } };
      yield { type: "run_end", data: { [s.stream.key]: s.stream.structured } };
    },
  } as unknown as Runner;
}

defineArea("scripts", {
  "health-check": async (i) => {
    cleanEnv(i.env);
    const main = await freshMain("health-check");
    return stdoutOf(() => main(i.argv));
  },
  "bench-table": async (i) => {
    const main = await freshMain("bench-memory-write-mode");
    return stdoutOf(() =>
      main(["--iterations", String(i.iterations), "--mem-latency-ms", String(i.mem_latency_ms)]),
    );
  },
  "structured-output": async (i) => {
    const { main } = await import("../../../scripts/check-structured-output.ts");
    const queue = [...(i.scenarios as Scenario[])];
    return stdoutOf(() => main(i.argv, () => stubRunner(queue.shift() as Scenario)));
  },
});
