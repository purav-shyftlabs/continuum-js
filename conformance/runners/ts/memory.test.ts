// memory conformance: fixtures/memory/scopes against @shyftlabs/continuum-memory's scope registry (05-WP2),
// fixtures/memory/config against MemoryConfig.to_mem0_config() (05-WP3), fixtures/memory/provider
// against Mem0Provider's init (the credentials Python mem0's clients require).
import { getLogger, Handler, type LogRecord, settings } from "@shyftlabs/continuum-core";
import {
  getScopeDefinition,
  isScopeRegistered,
  listScopes,
  MemoryConfig,
  MemoryScope,
  registerScope,
} from "../../../packages/memory/src/index.js"; // from src: the package exports point at dist
import { Mem0Provider } from "../../../packages/memory-mem0/src/index.js";
import { defineArea } from "./cases.js";
import { intelligenceAdapters } from "./memory-intelligence.js";

interface ScopeDef {
  name: string;
  required_field: string | null;
  description: string;
  default_identifier: Record<string, string> | null;
}

const MODES = (defs: ScopeDef[]): string[] => [
  "shared",
  "user",
  "agent",
  "conversation",
  ...defs.map((d) => d.name),
  "galaxy",
];

const registerAll = (defs: ScopeDef[]): void => {
  for (const d of defs) {
    registerScope(d.name, {
      requiredField: d.required_field,
      description: d.description,
      defaultIdentifier: d.default_identifier,
    });
  }
};

/** Scope ValueErrors are plain Errors in TS; tag them so the runner compares the message too. */
function valueError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e as Error, { pyName: "ValueError" });
  }
}

const capture = (fn: () => unknown): unknown => {
  try {
    return fn();
  } catch (e) {
    return { error: "ValueError", message: (e as Error).message };
  }
};

// biome-ignore lint/suspicious/noExplicitAny: case input is arbitrary JSON
function build(i: any): MemoryScope {
  const ids = { userId: i.user_id, agentId: i.agent_id, conversationId: i.conversation_id };
  switch (i.via) {
    case "init":
      return new MemoryScope({ ...ids, customIdentifiers: i.custom });
    case "from_identifiers":
      return MemoryScope.fromIdentifiers({ ...ids, customIds: i.custom });
    case "from_isolation_mode":
      return MemoryScope.fromIsolationMode(i.mode, { ...ids, customIds: i.custom });
    case "shared":
      return MemoryScope.shared();
    case "user":
      return MemoryScope.user(i.user_id);
    case "agent":
      return MemoryScope.agent(i.agent_id);
    default:
      return MemoryScope.conversation(i.conversation_id);
  }
}

/** Run `fn` under the case's environment (null = unset) and gateway settings, then restore both. */
function withEnv<T>(
  env: Record<string, string | null>,
  gateway: { smart_gateway_url: string | null; smart_gateway_api_key: string | null },
  fn: () => T,
): T {
  const savedEnv = Object.keys(env).map((k) => [k, process.env[k]] as const);
  const saved = [settings.smartGatewayUrl, settings.smartGatewayApiKey] as const;
  const set = (k: string, v: string | null | undefined) => {
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  };
  try {
    for (const [k, v] of Object.entries(env)) set(k, v);
    settings.smartGatewayUrl = gateway.smart_gateway_url;
    settings.smartGatewayApiKey = gateway.smart_gateway_api_key;
    return fn();
  } catch (e) {
    // Compare Python's str(e): OrchestratorError.toString() adds the code and context.
    throw Object.assign(new Error(String(e)), { pyName: (e as Error).name });
  } finally {
    [settings.smartGatewayUrl, settings.smartGatewayApiKey] = saved;
    for (const [k, v] of savedEnv) set(k, v);
  }
}

/** WARNING-and-above records of the mem0 provider's logger, as `[levelname, message]`. */
class Grab extends Handler {
  readonly records: [string, string][] = [];
  emit(record: LogRecord): void {
    if (record.levelno >= 30) this.records.push([record.levelname, record.getMessage()]);
  }
}

/** The mem0 Memory seam the provider gates (createMemory/updateMemory); never reaches a network. */
class StandInMemory {
  async createMemory(data: string): Promise<string> {
    return data;
  }
  async updateMemory(memoryId: string, data: string): Promise<string> {
    return memoryId + data;
  }
}

/** Mem0Provider init over a stand-in mem0 Memory: only the credential check can fail it. */
// biome-ignore lint/suspicious/noExplicitAny: case input is arbitrary JSON
function initCredentials(i: any): unknown {
  const log = getLogger("continuum.memory.providers.mem0");
  const grab = new Grab();
  log.addHandler(grab);
  try {
    const outcome = withEnv(i.env, i.settings, () => {
      try {
        new Mem0Provider(new MemoryConfig(i.config), { memoryClass: StandInMemory as never });
        return { initialized: true };
      } catch (e) {
        // Python's str() leaves out the chained cause that TS's toString() appends.
        return { error: (e as Error).name, message: String(e).split(" | Caused by: ")[0] };
      }
    });
    return { outcome, logs: grab.records };
  } finally {
    log.removeHandler(grab);
  }
}

defineArea("memory", {
  "provider/init-credentials": initCredentials,
  ...intelligenceAdapters,
  "config/to-mem0-config": (i) =>
    withEnv(i.env, i.settings, () => new MemoryConfig(i.config).to_mem0_config()),
  "scopes/build": (i) => {
    registerAll(i.register);
    const s = valueError(() => build(i));
    const modes = MODES(i.register);
    return {
      dict: s.toDict(),
      identifiers: s.toIdentifiers(),
      metadata: s.toMetadata(),
      repr: s.repr(),
      str: String(s),
      is_empty: s.isEmpty(),
      primary: Object.fromEntries(modes.map((m) => [m, capture(() => s.getPrimaryIdentifier(m))])),
      validate: Object.fromEntries(modes.map((m) => [m, s.validateForMode(m)])),
    };
  },
  "scopes/registry": (i) => {
    registerAll(i.register);
    const definition = capture(() => {
      const d = getScopeDefinition(i.name);
      return {
        name: d.name,
        required_field: d.requiredField,
        description: d.description,
        default_identifier: d.defaultIdentifier,
      };
    });
    return {
      registered: isScopeRegistered(i.name),
      definition,
      scopes: listScopes(),
    };
  },
});
