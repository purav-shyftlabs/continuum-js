// TS-only: toMem0TsConfig (spec 05 §4.6), checked on the dicts the real MemoryConfig.to_mem0_config()
// builds from generated settings: every key mem0-TS reads is camelCase, no value is lost or changed,
// the input is untouched, and a provider mem0ai/oss lacks fails with MemoryConfigurationError.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryConfig, MemoryConfigurationError } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toMem0TsConfig } from "../../src/index.js";
import { withRuntimeHistoryStore } from "../../src/mem0-config.js";

const word = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}$/);
const settings = fc.record({
  embedder_provider: fc.constantFrom(
    "openai",
    "azure_openai",
    "huggingface",
    "ollama",
    "gemini",
    "vertexai",
  ),
  embedder_model: word,
  embedder_api_key: fc.option(word, { nil: null }),
  embedder_api_base: fc.option(
    word.map((w) => `http://${w}`),
    { nil: null },
  ),
  embedding_dims: fc.integer({ min: 1, max: 4096 }),
  memory_llm_model: fc.constantFrom("gpt-4o-mini", "gemini/gemini-2.5-flash", "claude-sonnet-4"),
  vector_store_provider: fc.constantFrom("qdrant" as const, "milvus" as const),
  qdrant_collection: word,
  milvus_collection: word,
  reranker_enabled: fc.boolean(),
});

const pyConfig = (s: Record<string, unknown>) =>
  new MemoryConfig({
    enabled: true,
    qdrant_host: "localhost",
    milvus_host: "localhost",
    history_db_path: join(tmpdir(), "continuum_mem0_test.db"),
    ...s,
  }).to_mem0_config();

const SNAKE = /_[a-z0-9]/;

describe("toMem0TsConfig", () => {
  it("camelCases every key mem0-TS reads and keeps every value", () => {
    fc.assert(
      fc.property(settings, (s) => {
        const py = pyConfig(s);
        const before = structuredClone(py);
        const ts = toMem0TsConfig(py);
        expect(py, "the input is untouched").toEqual(before);
        expect(Object.keys(ts).filter((k) => SNAKE.test(k))).toEqual([]);
        expect(ts.historyDbPath).toBe(py.history_db_path);
        expect(ts.version).toBe("v1.1");
        for (const [pyKey, tsKey] of [
          ["llm", "llm"],
          ["embedder", "embedder"],
          ["vector_store", "vectorStore"],
        ] as const) {
          const pyBlock = py[pyKey] as { provider: string; config: Record<string, unknown> };
          const tsBlock = ts[tsKey] as { provider: string; config: Record<string, unknown> };
          expect(tsBlock.provider).toBe(pyBlock.provider);
          expect(Object.keys(tsBlock.config).filter((k) => SNAKE.test(k))).toEqual([]);
          // Same values (renames aside): nothing dropped, nothing invented except `dimension`.
          const values = (o: Record<string, unknown>) =>
            Object.values(o).map((v) => JSON.stringify(v));
          const tsValues = values(tsBlock.config);
          for (const v of values(pyBlock.config)) {
            if (!v.startsWith("{")) expect(tsValues).toContain(v);
          }
        }
        const emb = (ts.embedder as { config: Record<string, unknown> }).config;
        expect(emb.embeddingDims).toBe(s.embedding_dims);
        expect(emb.model).toBe((py.embedder as { config: { model: unknown } }).config.model);
        const vs = (ts.vectorStore as { config: Record<string, unknown> }).config;
        expect(vs.embeddingModelDims).toBe(s.embedding_dims);
        expect(vs.dimension).toBe(s.embedding_dims);
        expect(vs.collectionName).toBe(
          s.vector_store_provider === "milvus" ? s.milvus_collection : s.qdrant_collection,
        );
        expect("reranker" in ts).toBe(s.reranker_enabled);
      }),
      { numRuns: 60 },
    );
  });

  it("maps the renamed keys", () => {
    fc.assert(
      fc.property(word, word, (base, endpoint) => {
        const ts = toMem0TsConfig({
          llm: { provider: "openai", config: { api_key: "k", openai_base_url: base } },
          embedder: {
            provider: "azure_openai",
            config: {
              azure_kwargs: { azure_endpoint: endpoint, api_version: "v" },
              project_id: "p",
            },
          },
          vector_store: { provider: "qdrant", config: { ollama_base_url: base } },
        });
        expect((ts.llm as { config: unknown }).config).toEqual({ apiKey: "k", baseURL: base });
        expect((ts.embedder as { config: unknown }).config).toEqual({
          modelProperties: { endpoint, apiVersion: "v" },
          googleProjectId: "p",
        });
        expect((ts.vectorStore as { config: unknown }).config).toEqual({ url: base });
      }),
      { numRuns: 20 },
    );
  });

  it("rejects a provider mem0ai/oss does not ship", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("llm", "embedder", "vector_store", "reranker"),
        word.filter(
          (w) => !["openai", "gemini", "anthropic", "qdrant", "milvus", "cohere"].includes(w),
        ),
        (block, provider) => {
          const err = (() => {
            try {
              toMem0TsConfig({ [block]: { provider, config: {} } });
            } catch (e) {
              return e;
            }
          })();
          expect(err).toBeInstanceOf(MemoryConfigurationError);
          expect((err as Error).message).toBe(
            `Unsupported ${block.replace("_", " ")} provider in the TypeScript mem0 provider: ${provider}`,
          );
        },
      ),
      { numRuns: 30 },
    );
  });

  it("the cohere embedder is unsupported (it is not in mem0ai 3.3.1)", () => {
    expect(() =>
      toMem0TsConfig(
        pyConfig({ embedder_provider: "cohere", embedder_model: "m", embedding_dims: 8 }),
      ),
    ).toThrow("Unsupported embedder provider in the TypeScript mem0 provider: cohere");
  });
});

describe("toMem0TsConfig: the OpenAI LLM base URL (TS-only)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const llm = (config: Record<string, unknown>) =>
    (
      toMem0TsConfig({ llm: { provider: "openai", config } }).llm as {
        config: Record<string, unknown>;
      }
    ).config;

  it("takes OPENAI_BASE_URL, else OPENAI_API_BASE, only when the block has none", () => {
    fc.assert(
      fc.property(
        fc.option(
          word.map((w) => `http://${w}`),
          { nil: "" },
        ),
        fc.option(
          word.map((w) => `http://${w}`),
          { nil: "" },
        ),
        fc.option(
          word.map((w) => `http://${w}`),
          { nil: undefined },
        ),
        (baseUrl, apiBase, own) => {
          vi.stubEnv("OPENAI_BASE_URL", baseUrl);
          vi.stubEnv("OPENAI_API_BASE", apiBase);
          const got = llm(own === undefined ? { model: "gpt-4o-mini" } : { openai_base_url: own });
          expect(got.baseURL).toBe(own ?? (baseUrl || apiBase || undefined));
        },
      ),
    );
  });

  it("leaves other providers alone", () => {
    vi.stubEnv("OPENAI_BASE_URL", "http://proxy");
    const out = toMem0TsConfig({ llm: { provider: "gemini", config: { model: "m" } } }).llm as {
      config: Record<string, unknown>;
    };
    expect(out.config.baseURL).toBeUndefined();
  });
});

describe("withRuntimeHistoryStore (TS-only)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const base = { vectorStore: { provider: "qdrant", config: {} }, historyDbPath: "/tmp/h.db" };

  it("keeps the SQLite history on Node; uses the in-memory store on Bun and Deno", () => {
    // This suite also runs on Bun and Deno (CI): the Node case only holds on Node.
    const g = globalThis as { Bun?: unknown; Deno?: unknown };
    if (g.Bun === undefined && g.Deno === undefined)
      expect(withRuntimeHistoryStore(base)).toBe(base);
    for (const runtime of ["Bun", "Deno"]) {
      vi.stubGlobal(runtime, {});
      const out = withRuntimeHistoryStore(base);
      expect(out.historyStore).toEqual({ provider: "memory", config: {} });
      expect({ ...out, historyStore: undefined }).toEqual({ ...base, historyStore: undefined });
      expect(base).not.toHaveProperty("historyStore");
      vi.unstubAllGlobals();
    }
  });

  it("never overrides a history store the config sets, or a disabled history", () => {
    vi.stubGlobal("Bun", {});
    const own = { ...base, historyStore: { provider: "supabase", config: {} } };
    expect(withRuntimeHistoryStore(own)).toBe(own);
    const off = { ...base, disableHistory: true };
    expect(withRuntimeHistoryStore(off)).toBe(off);
  });
});
