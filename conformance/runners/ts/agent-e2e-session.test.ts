// Phase 3 gate, "session continues in Python" (spec 08 section 4.4 live interop): a two-turn session
// scenario recorded by Python (conformance/e2e/agent_e2e.py) is split across the languages on a real
// Redis. TS runs turn 1 and the REAL Python AgentRunner continues turn 2 in the same session, and the
// reverse. Turn 2's cassette was recorded with turn 1 in the history, and the strict body match only
// passes when the continuing runner sent that history, i.e. it read the other language's session.
// Env-gated: CONTINUUM_E2E_REDIS=1 with REDIS_HOST/REDIS_PORT, and the Python venv (.cache/py or
// CONTINUUM_PY) with the SDK at reference/continuum-python/src (or CONTINUUM_PY_SRC).
import { execFileSync } from "node:child_process";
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

type Dict = Record<string, unknown>;
const ROOT = new URL("../../../", import.meta.url).pathname;
const PYTHON = process.env.CONTINUUM_PY || `${ROOT}.cache/py/bin/python`;
const dir = `${CASSETTE_DIR}/agent`;
const sessions = existsSync(dir)
  ? [
      ...new Set(
        readdirSync(dir)
          .filter((f) => f.startsWith("session-"))
          .map((f) => f.slice(0, 10)),
      ),
    ]
  : [];
const load = (name: string) =>
  (JSON.parse(readFileSync(`${dir}/${name}.json`, "utf8")) as { call: AgentSpec }).call;
const enabled = process.env.CONTINUUM_E2E_REDIS === "1" && existsSync(PYTHON);

/** One turn in the real Python runner on the same Redis (agent_e2e.py turn). */
function pythonTurn(name: string, turn: number, sid: string, prefix: string): Dict {
  const out = execFileSync(
    PYTHON,
    [`${ROOT}conformance/e2e/agent_e2e.py`, "turn", name, String(turn), sid],
    {
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        CONTINUUM_ALLOW_INSECURE: "1",
        E2E_PREFIX: prefix,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(out.trim().split("\n").at(-1) as string) as Dict;
}

/** Turn 2 as recorded: the reply, the whole session and turn 2's own memory calls. */
function expectTurn2(got: Dict, expected: Dict): void {
  const mem = (r: Dict) => r.memory as { adds: unknown[]; searches: unknown[] };
  const { memory: _g, ...rest } = strip(got);
  const { memory: _e, ...want } = strip(expected);
  expect(rest).toEqual(want);
  expect(mem(got).adds).toEqual(mem(expected).adds.slice(-mem(got).adds.length));
  expect(mem(got).searches.at(-1)).toEqual(mem(expected).searches.at(-1));
  expect((got.session as unknown[]).length).toBe(4);
}

afterEach(() => useFetch(null));

let n = 0;
describe.skipIf(!enabled)("agent session continues across languages on Redis", () => {
  for (const s of sessions) {
    it(`${s}: TS turn 1, Python turn 2`, async () => {
      const prefix = `e2e-x-${process.pid}-${n++}`;
      const t1 = load(`${s}-turn1`);
      const built = await build(t1, await redisProvider(prefix));
      const sid = await built.sessions.getOrCreateSession(null, t1.user_id);
      const turn1 = (t1.turn_inputs as string[])[0] as string;
      expect(strip(await replayTurn(`${s}-turn1`, t1, turn1, sid, built))).toEqual(
        strip(t1.expected),
      );
      expectTurn2(pythonTurn(s, 2, sid, prefix), load(`${s}-turn2`).expected);
    });

    it(`${s}: Python turn 1, TS turn 2`, async () => {
      const prefix = `e2e-x-${process.pid}-${n++}`;
      const py = pythonTurn(s, 1, "-", prefix);
      const t1 = load(`${s}-turn1`);
      expect(strip(py)).toEqual(strip(t1.expected));
      const t2 = load(`${s}-turn2`);
      const built = await build(t2, await redisProvider(prefix));
      const turn2 = (t2.turn_inputs as string[])[1] as string;
      const got = await replayTurn(`${s}-turn2`, t2, turn2, py.session_id as string, built);
      expectTurn2(got, t2.expected);
    });
  }
});
