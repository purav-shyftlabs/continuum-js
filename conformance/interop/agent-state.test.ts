// TS-only: agent-state interop (spec 01 section 6 WP8), the Python<->TS golden round trip on a real
// Redis. Python writes generated RunStates (RunStateManager) and session messages
// (SessionService.save_messages, with a tool_execution_summary) and TS reads them back through its
// SDK; then TS writes its own and the real Python reads them (conformance/interop/py-agent-interop.py).
// Each side checks the loaded to_dict() equals the writer's and re-serialises to the stored bytes.
// Env-gated: CONTINUUM_E2E_REDIS=1 with REDIS_HOST/REDIS_PORT, and the Python venv (.cache/py or
// CONTINUUM_PY) with the SDK at reference/continuum-python/src (or CONTINUUM_PY_SRC).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pyDeepEqual, pyJsonDumps } from "@shyftlabs/continuum-core";
import { ChatMessage } from "@shyftlabs/continuum-llm";
import { SessionClient, SessionConfig, SessionMessage } from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "@shyftlabs/continuum-session-redis";
import fc from "fast-check";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as agentPkg from "../../packages/agent/src/index.js"; // from src: exports point at dist

const { AgentConfig, AgentMemoryConfig, BaseAgent, RunState, RunStateManager, SessionService } =
  agentPkg;
type Dict = Record<string, unknown>;
interface Doc {
  seed: string;
  session_prefix: string;
  run_states: { state: Dict; raw: string }[];
  sessions: { session_id: string; entries: Dict[]; raw: string[] }[];
}

const ROOT = new URL("../../", import.meta.url).pathname;
const PYTHON = process.env.CONTINUUM_PY || `${ROOT}.cache/py/bin/python`;
const enabled = process.env.CONTINUUM_E2E_REDIS === "1" && existsSync(PYTHON);
const HOST = process.env.REDIS_HOST || "localhost";
const PORT = Number(process.env.REDIS_PORT || "6379");
const PASSWORD = process.env.REDIS_PASSWORD ?? null;
const N = 8;

/** py-agent-interop.py in the real Python SDK, on the same Redis. */
function python(...args: string[]): void {
  execFileSync(PYTHON, [`${ROOT}conformance/interop/py-agent-interop.py`, ...args], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      CONTINUUM_ALLOW_INSECURE: "1",
      SESSION_REDIS_HOST: HOST,
      SESSION_REDIS_PORT: String(PORT),
      MEMORY_ENABLED: "false",
      LOG_LEVEL: "ERROR",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const fixture = <T>(path: string): T[] =>
  (
    JSON.parse(readFileSync(`${ROOT}conformance/fixtures/${path}`, "utf8")) as {
      input: Dict;
      expected: unknown;
    }[]
  ).map((c) => c as T);

let dir: string;
let redis: Redis;
let manager: InstanceType<typeof RunStateManager>;
async function sessionClient(prefix: string): Promise<SessionClient> {
  vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "1"); // a throwaway password-less test Redis
  const config = new SessionConfig({
    enabled: true,
    redis_host: HOST,
    redis_port: PORT,
    redis_password: PASSWORD,
    key_prefix: prefix,
    require_principal: false,
  });
  const provider = new RedisSessionProvider(config, { autoInitialize: false });
  if (!(await provider.aping())) throw new Error(`Redis unreachable: ${provider.lastProbeError}`);
  return new SessionClient({ sessionConfig: config, provider });
}

beforeAll(async () => {
  if (!enabled) return;
  dir = mkdtempSync(join(tmpdir(), "agent-interop-"));
  redis = new Redis({ host: HOST, port: PORT, password: PASSWORD ?? undefined });
  manager = new RunStateManager({ redisHost: HOST, redisPort: PORT, redisPassword: PASSWORD });
  expect(await manager.ready).toBe(true);
});

afterAll(() => {
  if (!enabled) return;
  manager.close();
  redis.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!enabled)("agent state crosses languages through Redis", () => {
  it("Python writes run states and session messages, TS reads them", async () => {
    const out = join(dir, "py");
    python("write", out, String(Date.now()));
    const doc = JSON.parse(readFileSync(join(out, "agent.json"), "utf8")) as Doc;
    expect(doc.run_states).toHaveLength(N);
    for (const { state, raw } of doc.run_states) {
      const got = await manager.load(state.run_id as string);
      expect(got).not.toBeNull();
      expect(pyDeepEqual(got?.toDict(), state)).toBe(true);
      expect(pyJsonDumps(got?.toDict())).toBe(raw);
    }
    const client = await sessionClient(doc.session_prefix);
    for (const s of doc.sessions) {
      const raw = await redis.lrange(`${doc.session_prefix}:${s.session_id}:messages`, 0, -1);
      expect(raw).toEqual(s.raw);
      const read = raw.map((e) => SessionMessage.fromDict(JSON.parse(e) as Dict).toDict());
      expect(pyDeepEqual(read, s.entries)).toBe(true);
      expect(read.map((d) => pyJsonDumps(d))).toEqual(raw);
      const summaries = read.filter((d) => "tool_execution_summary" in (d.metadata as Dict));
      expect(summaries.length).toBeGreaterThan(0);
      const history = await client.getConversationHistory(s.session_id);
      expect(
        pyDeepEqual(
          history.map((m) => ChatMessage.toDict(m)),
          s.entries.map((e) => e.message),
        ),
      ).toBe(true);
    }
  });

  it("TS writes run states and session messages, Python reads them", async () => {
    const seed = Date.now() % 2 ** 31;
    const prefix = `interop-agent-ts:${seed}`;
    // Python-generated shapes: run states (to_dict) and tool summaries (to_dict) from the fixtures.
    const states = fixture<{ input: { state: Dict } }>("run-state/save.json");
    const summaries = fixture<{ expected: Dict }>("agent/tool-summary.json").filter(
      (c) => (c.expected.tool_count as number) > 0,
    );
    const doc: Doc = { seed: String(seed), session_prefix: prefix, run_states: [], sessions: [] };
    for (const [i, c] of fc.sample(fc.constantFrom(...states), { seed, numRuns: N }).entries()) {
      const state = RunState.fromDict({ ...c.input.state, run_id: `run_ts_${seed}_${i}` });
      await manager.save(state);
      const raw = (await redis.get(`${RunStateManager.KEY_PREFIX}:${state.runId}`)) as string;
      doc.run_states.push({ state: state.toDict(), raw });
    }
    const client = await sessionClient(prefix);
    const service = new SessionService({ sessionClient: client });
    const agent = new BaseAgent({
      name: "interop-agent",
      instructions: "x",
      memoryConfig: new AgentMemoryConfig({ searchMemories: false, storeMemories: false }),
      config: new AgentConfig({ logToSession: true }),
    });
    const text = fc.string({ unit: "grapheme", minLength: 1, maxLength: 30 });
    const extra = fc.record(
      {
        role: fc.constantFrom("system", "user", "assistant", "tool"),
        content: fc.option(text, { nil: null }),
        tool_calls: fc.array(
          fc.record({
            id: text.map((s) => `call_${s}`),
            type: fc.constant("function"),
            function: fc.record({ name: text, arguments: fc.json() }),
          }),
          { maxLength: 2 },
        ),
      },
      { requiredKeys: ["role"] },
    );
    const turn = fc.record({
      user: text,
      extra: fc.array(extra, { maxLength: 4 }),
      answer: text,
      summary: fc.constantFrom(...summaries),
    });
    for (const [i, t] of fc.sample(turn, { seed, numRuns: N }).entries()) {
      const sid = await client.getOrCreateSession(null, `user-${seed}-${i}`);
      const messages: Dict[] = [
        { role: "user", content: t.user },
        ...t.extra,
        { role: "assistant", content: t.answer },
      ];
      await service.saveMessages(agent, messages, 0, sid, {
        toolExecutionSummary: t.summary.expected,
        runId: `run_${seed}_${i}`,
      });
      const raw = await redis.lrange(`${prefix}:${sid}:messages`, 0, -1);
      doc.sessions.push({
        session_id: sid,
        entries: raw.map((e) => JSON.parse(e) as Dict),
        raw,
      });
    }
    const out = join(dir, "ts");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "agent.json"), `${JSON.stringify(doc, null, 2)}\n`);
    expect(() => python("verify", out)).not.toThrow();
  });
});
