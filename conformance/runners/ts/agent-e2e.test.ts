// Phase 3 gate (spec 08 sections 3.5 and 4.3 item 3, spec 01 section 3.7): every cassette in
// conformance/cassettes/agent was recorded by the REAL Python AgentRunner (conformance/e2e/agent_e2e.py)
// for one generated scenario: plain answer, one tool, several tools, tool errors, handoff and a
// provider error, through run_stream ("stream-*") and run() ("run-*"), plus two-turn sessions.
// The TS AgentRunner replays the same cassette (the whole request body must match) and must produce
// the byte-identical serialized event sequence, the same response, session history and memory calls.
// With CONTINUUM_E2E_REDIS=1 (and REDIS_HOST/REDIS_PORT) the run and session scenarios also run on a
// real Redis session store.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { CASSETTE_DIR } from "../../../packages/test-utils/src/cassette.ts";
import {
  type AgentSpec,
  build,
  redisProvider,
  replayTurn,
  strip,
  useFetch,
} from "./agent-e2e-harness.ts";

const dir = `${CASSETTE_DIR}/agent`;
const files = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
  : [];
const load = (name: string) =>
  (JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { call: AgentSpec }).call;
const single = files.filter((f) => !f.startsWith("session-")).map((f) => f.slice(0, -5));
const sessions = [
  ...new Set(files.filter((f) => f.startsWith("session-")).map((f) => f.slice(0, 10))),
];
const REDIS = process.env.CONTINUUM_E2E_REDIS === "1";

afterEach(() => useFetch(null));

describe.each([
  ["in-memory sessions", false],
  ["Redis sessions", true],
] as const)("agent end to end on cassettes (%s)", (_label, redis) => {
  const names = redis ? single.filter((n) => n.startsWith("run-")) : single;
  it.skipIf(redis && !REDIS)("covers every scenario kind in both modes", () => {
    const kinds = new Set(names.map((n) => `${load(n).mode}:${load(n).kind}`));
    const want = ["plain", "tool", "multi_tool", "tool_error", "handoff", "run_error", "max_turns"];
    for (const mode of redis ? ["run"] : ["stream", "run"])
      for (const k of want) expect(kinds.has(`${mode}:${k}`), `${mode}:${k}`).toBe(true);
  });

  for (const name of names) {
    it.skipIf(redis && !REDIS)(`${name} matches Python`, async () => {
      const spec = load(name);
      const built = await build(spec, redis ? await redisProvider() : undefined);
      const got = await replayTurn(name, spec, spec.input, null, built);
      // stream mode: the serialized event sequence is compared as a string, byte for byte
      if (spec.mode === "stream") expect(got.events).toBe(spec.expected.events);
      expect(strip(got)).toEqual(strip(spec.expected));
    });
  }

  for (const s of sessions) {
    it.skipIf(redis && !REDIS)(`${s} continues the session in turn 2`, async () => {
      const spec = load(`${s}-turn1`);
      const built = await build(spec, redis ? await redisProvider() : undefined);
      const sid = await built.sessions.getOrCreateSession(null, spec.user_id);
      for (const turn of [1, 2]) {
        const call = load(`${s}-turn${turn}`);
        const got = await replayTurn(
          `${s}-turn${turn}`,
          call,
          (call.turn_inputs as string[])[turn - 1] as string,
          sid,
          built,
        );
        expect(strip(got)).toEqual(strip(call.expected));
      }
    });
  }
});
