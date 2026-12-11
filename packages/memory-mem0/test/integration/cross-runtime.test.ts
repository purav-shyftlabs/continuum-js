// TS-only (spec 05 §4.6 item 6, 05-WP8): the shared-Qdrant mem0 experiment. A real Python 2.1.0
// MemoryClient (conformance/interop/py-mem0.py) and this TS MemoryClient use one Qdrant collection;
// each writes generated rows (infer=false, so no LLM) and the other reads them back through
// get_all and search. Both replace the embedder with the same fake (fakeEmbed), so no API key or
// model download is needed. Skips without .cache/py, mem0ai or a reachable Qdrant
// (QDRANT_HOST / QDRANT_PORT, default localhost:6333).
//
// Result (mem0 1.0.11 Python, mem0ai 3.3.1 TS): the payload keys that scope and read a row
// (user_id, agent_id, run_id, data, hash) are identical; the timestamp keys are not (Python
// created_at/updated_at, mem0ai createdAt/updatedAt). Decision, as §4.6 item 6 prescribes: the
// payload-normalising wrapper (src/timestamp-payload.ts) makes TS store Python's spelling, so both
// runtimes read each other's rows in every isolation mode (user, agent, conversation) with text,
// hash, scope id and created_at intact. mem0ai's textLemmatized stays in the payload (BM25 input)
// and shows up in Python's metadata. The SQLite history DB must still not be shared.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { MemoryClient, MemoryConfig, type MemoryEntry } from "@shyftlabs/continuum-memory";
import { test as it } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, vi } from "vitest";
import { MEM0_AVAILABLE } from "../../src/index.js";

// mem0ai reads MEM0_TELEMETRY once, when it loads: keep a test run from phoning home.
vi.hoisted(() => {
  process.env.MEM0_TELEMETRY ??= "false";
});

type Dict = Record<string, unknown>;
type Isolation = "user" | "agent" | "conversation";
interface Row {
  text: string;
  scope_id: string;
}
interface ReadResult {
  get_all: Dict[];
  search: Dict[];
}
/** The MemoryClient option, MemoryEntry.toDict() key and stored payload key for each mode. */
const SCOPE = {
  user: { option: "userId", entry: "user_id", payload: "user_id" },
  agent: { option: "agentId", entry: "agent_id", payload: "agent_id" },
  conversation: { option: "conversationId", entry: "conversation_id", payload: "run_id" },
} as const;

const ROOT = resolve(import.meta.dirname, "../../../..");
const PYTHON = resolve(ROOT, ".cache/py/bin/python");
const SCRIPT = resolve(ROOT, "conformance/interop/py-mem0.py");
const QDRANT = {
  host: process.env.QDRANT_HOST || "localhost",
  port: Number(process.env.QDRANT_PORT || "6333"),
};
const QDRANT_URL = `http://${QDRANT.host}:${QDRANT.port}`;
const DIMS = 8;

/** Qdrant answers its REST API (plain fetch: no client package needed). */
const qdrantUp = (): Promise<boolean> =>
  fetch(`${QDRANT_URL}/collections`).then(
    (r) => r.ok,
    () => false,
  );

/** The same deterministic vector as py-mem0.py: 1 + count of code points with code % 8 == i. */
function fakeEmbed(text: string): number[] {
  const v: number[] = Array(DIMS).fill(1);
  for (const ch of text) {
    const i = (ch.codePointAt(0) as number) % DIMS;
    v[i] = (v[i] as number) + 1;
  }
  return v;
}

// Neither runtime makes a network call to a model: infer=false and a fake embedder. The child gets
// placeholder keys so a real one from .env never reaches it.
const childEnv = (tmpDir: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: tmpDir, // mem0 keeps its ~/.mem0 config here
  PYTHONDONTWRITEBYTECODE: "1",
  CONTINUUM_PY_SRC: resolve(ROOT, "reference/continuum-python/src"),
  QDRANT_HOST: QDRANT.host,
  QDRANT_PORT: String(QDRANT.port),
  MEM0_HISTORY_DB: join(tmpDir, "py-history.db"),
  MEM0_TELEMETRY: "False",
  OPENAI_API_KEY: "unused-fake",
});

function runPython(job: Dict, tmpDir: string): Promise<unknown> {
  return new Promise((ok, fail) => {
    const child = spawn(PYTHON, ["-W", "ignore", SCRIPT], {
      cwd: tmpDir,
      env: childEnv(tmpDir),
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", fail);
    // The SDK logs to stdout too; the result is the last line.
    child.on("close", (code) => {
      try {
        if (code !== 0) throw new Error(`py-mem0.py exited ${code}\n${err}`);
        ok(JSON.parse(out.trimEnd().split("\n").at(-1) as string));
      } catch (e) {
        fail(e);
      }
    });
    child.stdin.end(JSON.stringify(job));
  });
}

async function tsClient(
  collection: string,
  isolation: Isolation,
  tmpDir: string,
): Promise<MemoryClient> {
  const config = new MemoryConfig({
    enabled: true,
    vector_store_provider: "qdrant",
    qdrant_host: QDRANT.host,
    qdrant_port: QDRANT.port,
    qdrant_collection: collection,
    embedding_dims: DIMS,
    embedder_api_key: "unused-fake-embedder",
    memory_isolation: isolation,
    history_db_path: join(tmpDir, "ts-history.db"),
  });
  const client = await MemoryClient.create({ config });
  const memory = (client.provider as unknown as { _memory: { embedder: Dict } })._memory;
  memory.embedder.embed = async (text: string) => fakeEmbed(text);
  memory.embedder.embedBatch = async (texts: string[]) => texts.map(fakeEmbed);
  return client;
}

interface Runtime {
  write(collection: string, isolation: Isolation, rows: Row[], tmpDir: string): Promise<string[]>;
  read(
    collection: string,
    isolation: Isolation,
    scopeId: string,
    query: string,
    tmpDir: string,
  ): Promise<ReadResult>;
}

const python: Runtime = {
  write: async (collection, isolation, rows, tmpDir) =>
    (
      (await runPython({ op: "write", collection, isolation, rows }, tmpDir)) as {
        ids: string[];
      }
    ).ids,
  read: (collection, isolation, scopeId, query, tmpDir) =>
    runPython(
      { op: "read", collection, isolation, scope_id: scopeId, query },
      tmpDir,
    ) as Promise<ReadResult>,
};

const typescript: Runtime = {
  async write(collection, isolation, rows, tmpDir) {
    const client = await tsClient(collection, isolation, tmpDir);
    const ids: string[] = [];
    for (const r of rows) {
      const scope = { [SCOPE[isolation].option]: r.scope_id };
      const result = await client.add(r.text, { ...scope, infer: false });
      ids.push(...result.results.map((x) => String((x as Dict).id)));
    }
    return ids;
  },
  async read(collection, isolation, scopeId, query, tmpDir) {
    const client = await tsClient(collection, isolation, tmpDir);
    const scope = { [SCOPE[isolation].option]: scopeId };
    const all = await client.getAll(scope);
    const found = await client.search(query, { ...scope, limit: 10 });
    return {
      get_all: all.map((e: MemoryEntry) => e.toDict()),
      search: found.results.map((e: MemoryEntry) => e.toDict()),
    };
  },
};

/** The raw stored payloads, read over Qdrant's REST API. */
async function payloads(collection: string, ids: string[]): Promise<Map<string, Dict>> {
  const res = await fetch(`${QDRANT_URL}/collections/${collection}/points`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ids, with_payload: true }),
  });
  const { result } = (await res.json()) as { result: { id: string; payload: Dict }[] };
  return new Map(result.map((p) => [String(p.id), p.payload]));
}

const ID = fc.stringMatching(/^[a-z0-9_-]{1,16}$/);
const rows = fc
  .tuple(
    ID,
    ID,
    fc.uniqueArray(fc.string({ unit: "grapheme", minLength: 1, maxLength: 40 }), {
      minLength: 2,
      maxLength: 4,
      // mem0 skips a row whose text hash already exists for the scope.
      selector: (s) => s.trim(),
    }),
  )
  .filter(([a, b, texts]) => a !== b && texts.every((t) => t.trim().length > 0))
  .map(([mine, other, texts]) =>
    texts.map((text, i): Row => ({ text, scope_id: i === 0 ? other : mine })),
  );
const isolation = fc.constantFrom<Isolation>("user", "agent", "conversation");

const ready = MEM0_AVAILABLE && existsSync(PYTHON);

describe.skipIf(!ready)("cross-runtime mem0 rows on a shared Qdrant collection", () => {
  it.for([
    ["python", "typescript"],
    ["typescript", "python"],
  ] as const)("%s writes, %s reads", { timeout: 300_000 }, async ([w, r], { skip, tmpDir }) => {
    if (!(await qdrantUp())) skip(`Qdrant not available at ${QDRANT_URL}`);
    const writer = w === "python" ? python : typescript;
    const reader = r === "python" ? python : typescript;
    await fc.assert(
      fc.asyncProperty(isolation, rows, async (mode, input) => {
        const collection = `xrt_${randomUUID().replaceAll("-", "")}`;
        const key = SCOPE[mode];
        try {
          const ids = await writer.write(collection, mode, input, tmpDir);
          expect(ids).toHaveLength(input.length);
          const [other, ...mine] = input as [Row, ...Row[]];
          const scopeId = (mine[0] as Row).scope_id;
          const got = await reader.read(collection, mode, scopeId, (mine[0] as Row).text, tmpDir);
          const want = mine.map((row) => ({
            memory: row.text,
            scope: row.scope_id,
            id: ids[input.indexOf(row)],
          }));
          const shape = (e: Dict) => ({ memory: e.memory, scope: e[key.entry], id: e.id });
          const byId = (a: { id: unknown }, b: { id: unknown }) =>
            String(a.id).localeCompare(String(b.id));
          // Scoping holds across runtimes: only this user's rows, all of them, text intact.
          expect(got.get_all.map(shape).sort(byId)).toEqual(want.sort(byId));
          expect(got.search.map(shape).sort(byId)).toEqual(want.sort(byId));
          expect(got.get_all.some((e) => e[key.entry] === other.scope_id)).toBe(false);
          for (const e of got.get_all) expect(e.hash).toMatch(/^[0-9a-f]{32}$/);
          // The search hit with the query's own text scores ~1 (same fake vector).
          expect(got.search[0]?.memory).toBe((mine[0] as Row).text);
          // Both runtimes store Python's payload keys, and each reads the other's timestamps.
          const stored = await payloads(collection, ids);
          expect(stored.size).toBe(ids.length);
          for (const p of stored.values()) {
            expect(p[key.payload]).toBeTypeOf("string");
            expect(p.created_at).toBeTypeOf("string");
            expect(p).not.toHaveProperty("createdAt");
            expect(p).not.toHaveProperty("updatedAt");
          }
          for (const e of [...got.get_all, ...got.search]) {
            expect(Date.parse(e.created_at as string)).toBe(
              Date.parse(stored.get(e.id as string)?.created_at as string),
            );
          }
        } finally {
          await fetch(`${QDRANT_URL}/collections/${collection}`, { method: "DELETE" });
        }
      }),
      { numRuns: 3, endOnFailure: true },
    );
  });
});
