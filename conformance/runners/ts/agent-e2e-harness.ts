// TS twin of conformance/e2e/agent_e2e.py + agent_e2e_fakes.py (Phase 3 gate): the same agent
// (in-process function tools, keyword long-term memory, sessions) through the real AgentRunner, with
// the real OpenAIProvider replaying the Python-recorded cassette through its injectable fetch.
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { ChatMessage, LLMClient, registerProvider } from "@shyftlabs/continuum-llm";
import { OpenAIProvider } from "@shyftlabs/continuum-llm-openai";
import {
  BaseMemoryProvider,
  type MemoryAddOptions,
  MemoryAddResult,
  MemoryClient,
  MemoryConfig,
  MemoryEntry,
  type MemoryMessages,
  type MemorySearchOptions,
  MemorySearchResult,
} from "@shyftlabs/continuum-memory";
import {
  type BaseSessionProvider,
  MemorySessionProvider,
  SessionClient,
  SessionConfig,
} from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "@shyftlabs/continuum-session-redis";
import { FunctionTool, MCPServerFunction, MCPUtil, ToolExecutor } from "@shyftlabs/continuum-tools";
import { expect, vi } from "vitest";
import * as agentPkg from "../../../packages/agent/src/index.js"; // from src: exports point at dist
import { cassette, type FetchLike } from "../../../packages/test-utils/src/cassette.ts";

const { AgentConfig, AgentError, AgentMemoryConfig, AgentRunner, BaseAgent, Handoff } = agentPkg;
type Dict = Record<string, unknown>;

/** The `call` block of an agent cassette (a scenario from agent_e2e.py). */
export interface AgentSpec {
  name: string;
  kind: string;
  mode: "stream" | "run";
  input: string;
  user_id: string;
  memories: string[];
  instructions: string;
  turn_inputs?: string[];
  expected: Dict;
}

const MODEL = "gpt-4o-mini";
const MAX_TURNS = 3;
const KEY = "cassette-placeholder-key";
const SPECIALIST_PROMPT = "You are the specialist.";

// Python re.findall(r"\w+", s.lower()): Unicode letters, digits, marks and underscore.
const words = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}\p{M}_]+/gu) ?? []);

/** Long-term memory scored by shared words with the query (agent_e2e_fakes.KeywordMemory). */
export class KeywordMemory extends BaseMemoryProvider {
  override readonly supportsPreStoreFilter = true;
  entries: MemoryEntry[];
  adds: Dict[] = [];
  searches: Dict[] = [];

  constructor(userId: string, facts: string[]) {
    super();
    this.entries = facts.map((f, i) => new MemoryEntry({ id: `m${i}`, memory: f, userId }));
  }

  async add(messages: MemoryMessages, o: MemoryAddOptions = {}): Promise<MemoryAddResult> {
    this.adds.push({
      messages,
      user_id: o.userId ?? null,
      agent_id: o.agentId ?? null,
      conversation_id: o.conversationId ?? null,
      infer: o.infer ?? true,
    });
    return new MemoryAddResult({ message: "ok" });
  }

  async search(query: string, o: MemorySearchOptions = {}): Promise<MemorySearchResult> {
    const limit = o.limit ?? 5;
    this.searches.push({ query, user_id: o.userId ?? null, limit });
    const q = words(query);
    const hits: MemoryEntry[] = [];
    for (const e of this.entries) {
      const shared = [...q].filter((w) => words(e.memory).has(w)).length;
      if (shared && e.userId === (o.userId ?? null)) {
        hits.push(
          new MemoryEntry({ id: e.id, memory: e.memory, userId: e.userId, score: shared / q.size }),
        );
      }
    }
    const top = hits.toSorted((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit);
    return new MemorySearchResult({ results: top, query, limit, totalResults: top.length });
  }

  dump(): Dict {
    return { adds: this.adds, searches: this.searches };
  }

  get providerName(): string {
    return "keyword";
  }
  get isInitialized(): boolean {
    return true;
  }
  get(): never {
    throw new Error("NotImplementedError");
  }
  getAll(): never {
    throw new Error("NotImplementedError");
  }
  delete(): never {
    throw new Error("NotImplementedError");
  }
  deleteAll(): never {
    throw new Error("NotImplementedError");
  }
  update(): never {
    throw new Error("NotImplementedError");
  }
  history(): never {
    throw new Error("NotImplementedError");
  }
  reset(): never {
    throw new Error("NotImplementedError");
  }
  async close(): Promise<void> {}
}

let currentFetch: FetchLike | null = null;
// Every "gpt-" model resolves to an OpenAIProvider on the active cassette (Python: get_provider).
registerProvider("gpt-", () => {
  if (!currentFetch) throw new Error("no cassette fetch installed");
  return new OpenAIProvider({ apiKey: KEY, fetch: currentFetch });
});

/** Route LLM traffic to `fetch` (a cassette) until the next call. */
export function useFetch(fetch: FetchLike | null): void {
  currentFetch = fetch;
}

function toolsServer(): InstanceType<typeof MCPServerFunction> {
  const num = { type: "integer" };
  const explode = (a: Dict): never => {
    throw Object.assign(new Error(`exploded: ${(a.reason as string | undefined) ?? ""}`), {
      name: "ValueError",
    });
  };
  return new MCPServerFunction("kit", [
    new FunctionTool({
      name: "add",
      description: "Add two integers.",
      fn: (a) => (a.a as number) + (a.b as number),
      inputSchema: { type: "object", properties: { a: num, b: num }, required: ["a", "b"] },
    }),
    new FunctionTool({
      name: "weather",
      description: "Weather for a city.",
      fn: (a) => ({ city: a.city, temp_c: [...(a.city as string)].length * 3, sky: "clear" }),
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    }),
    new FunctionTool({
      name: "explode",
      description: "Always fails.",
      fn: explode,
      inputSchema: { type: "object", properties: { reason: { type: "string" } } },
    }),
  ]);
}

/** What one scenario runs on. */
export interface Built {
  runner: InstanceType<typeof AgentRunner>;
  agent: InstanceType<typeof BaseAgent>;
  sessions: SessionClient;
  memory: KeywordMemory;
}

/** The runner and agent of a scenario; sessions in memory unless a provider is given. */
export async function build(
  spec: AgentSpec,
  sessionProvider?: BaseSessionProvider,
): Promise<Built> {
  const server = toolsServer();
  const tools = await MCPUtil.getFunctionTools(server);
  const executor = new ToolExecutor({ toolRegistry: new Map([[server, null]]) });
  await executor.initialize();
  const memory = new KeywordMemory(spec.user_id, spec.memories);
  const memoryClient = new MemoryClient({
    config: new MemoryConfig({ enabled: true }),
    provider: memory,
  });
  const sessionConfig = new SessionConfig({ enabled: true, memory_write_mode: "sync" });
  const sessions = new SessionClient({
    sessionConfig,
    memoryClient,
    provider: sessionProvider ?? new MemorySessionProvider(sessionConfig),
  });
  const handoffs =
    spec.kind === "handoff"
      ? [new Handoff({ targetAgent: "specialist", description: "Hand off hard questions" })]
      : [];
  const agent = new BaseAgent({
    name: "e2e-agent",
    instructions: spec.instructions,
    model: MODEL,
    tools,
    toolExecutor: executor,
    handoffs,
    memoryConfig: new AgentMemoryConfig({ searchMemories: true, storeMemories: true }),
    config: new AgentConfig({ logToSession: true, maxTurns: MAX_TURNS }),
  });
  const specialist = new BaseAgent({
    name: "specialist",
    instructions: SPECIALIST_PROMPT,
    model: MODEL,
    memoryConfig: new AgentMemoryConfig({ searchMemories: false, storeMemories: false }),
    config: new AgentConfig({ logToSession: false }),
  });
  const runner = new AgentRunner({
    llmClient: new LLMClient({ enableLangfuse: false }),
    memoryClient: memoryClient,
    sessionClient: sessions,
    toolExecutor: executor,
    agentRegistry: { specialist },
  });
  return { runner, agent, sessions, memory };
}

const VOLATILE: Dict = { run_id: "<id>", timestamp: "<ts>", trace_id: "<id>", span_id: "<id>" };
const VOLATILE_DATA: Dict = {
  handoff_id: "<id>",
  latency_ms: "<ms>",
  duration_ms: "<ms>",
  step_id: "<id>",
};
const IDS = /run_[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const mask = (o: Dict, table: Dict): Dict =>
  Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, k in table && v != null ? table[k] : v]),
  );

// Spec 03 section 4 item 15 (accepted deviation): the provider SDK's own str(e) differs, Python
// "Error code: 401 - <msg>" from class AuthenticationError, JS "401 <msg>" from class Error.
const SDK_CODE = /Error code: (\d{3}) - /g;
const SDK_CAUSE = /Caused by: [A-Za-z]*Error: (\d{3}) /g;

/** agent_e2e.normalize_text: generated ids and the SDK error text inside an error message. */
export const normalizeText = (s: string): string =>
  s.replace(IDS, "<id>").replace(SDK_CODE, "$1 ").replace(SDK_CAUSE, "Caused by: <sdk-error>: $1 ");

/** agent_e2e.normalize_event. */
export function normalizeEvent(ev: Dict): Dict {
  const out = mask(ev, VOLATILE);
  if (out.data && typeof out.data === "object") {
    const data = mask(out.data as Dict, VOLATILE_DATA);
    if (typeof data.error === "string") data.error = normalizeText(data.error);
    out.data = data;
  }
  return out;
}

/** agent_e2e.run_turn: one turn (stream or run mode) and its observable result. */
export async function runTurn(
  spec: AgentSpec,
  text: string,
  sessionId: string | null,
  built: Built,
): Promise<Dict> {
  const { runner, agent, sessions, memory } = built;
  const sid = sessionId ?? (await sessions.getOrCreateSession(null, spec.user_id));
  const kw = { sessionId: sid, userId: spec.user_id };
  const out: Dict = {};
  const raised = (e: unknown): void => {
    if (!(e instanceof AgentError)) throw e;
    out.raised = { type: e.name, message: normalizeText(String(e)) };
  };
  if (spec.mode === "stream") {
    const events: Dict[] = [];
    try {
      for await (const ev of runner.runStream(agent, text, kw))
        events.push(normalizeEvent(ev.toDict()));
    } catch (e) {
      raised(e);
    }
    out.events = pyJsonDumps(events);
  } else {
    try {
      const res = await runner.run(agent, text, kw);
      out.response = {
        content: res.content,
        status: res.status,
        error: res.error,
        turn_count: res.turnCount,
        agent_name: res.agentName,
      };
    } catch (e) {
      raised(e);
    }
  }
  const history = await sessions.getConversationHistory(sid);
  return { ...out, session: history.map((m) => ChatMessage.toDict(m)), memory: memory.dump() };
}

/** Session timestamps are wall-clock (agent_e2e._strip). */
export function strip(result: Dict): Dict {
  const out = structuredClone(result);
  for (const m of (out.session as Dict[] | undefined) ?? []) delete m.timestamp;
  delete out.session_id;
  return out;
}

/** Replay `name` and run one turn; the cassette must be fully used. */
export async function replayTurn(
  name: string,
  spec: AgentSpec,
  text: string,
  sid: string | null,
  built: Built,
): Promise<Dict> {
  const fetch = cassette(`agent/${name}`, { mode: "replay" });
  useFetch(fetch);
  const got = await runTurn(spec, text, sid, built);
  expect(fetch.unused()).toBe(0);
  return got;
}

let prefixN = 0;
/** A Redis session provider on REDIS_HOST/REDIS_PORT under a fresh key prefix. */
export async function redisProvider(
  prefix = `e2e-ts-${process.pid}-${prefixN++}`,
): Promise<RedisSessionProvider> {
  vi.stubEnv("CONTINUUM_ALLOW_INSECURE", "1");
  const config = new SessionConfig({
    enabled: true,
    memory_write_mode: "sync",
    redis_host: process.env.REDIS_HOST || "localhost",
    redis_port: Number(process.env.REDIS_PORT || "6379"),
    key_prefix: prefix,
  });
  const provider = new RedisSessionProvider(config, { autoInitialize: false });
  if (!(await provider.aping())) throw new Error(`Redis unreachable: ${provider.lastProbeError}`);
  return provider;
}
