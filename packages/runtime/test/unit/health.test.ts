// TS-only: HealthCheck behaviour from spec 06 §3.9 (shapes, overall status, timeouts, every probe's
// messages and details) with mocked clients and generated inputs.
import { pyFloatRepr, pyRound } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getContainer,
  HealthCheck,
  HealthCheckResult,
  HealthStatus,
  healthInternals,
  OverallHealthResult,
  resetContainer,
} from "../../src/index.js";

const STATUSES = Object.values(HealthStatus);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?\+00:00$/;
const err = new Error("boom");

// Precedence of health.py's overall status: all healthy, then unhealthy, degraded, unknown.
function expectedOverall(statuses: string[]): string {
  if (statuses.every((s) => s === "healthy")) return "healthy";
  for (const s of ["unhealthy", "degraded"]) if (statuses.includes(s)) return s;
  return "unknown";
}

/** Replace the optional-package loader with `modules` (a missing name fails like an absent package). */
function mockModules(modules: Record<string, Record<string, unknown>>): void {
  vi.spyOn(healthInternals, "importModule").mockImplementation(async (name) => {
    const mod = modules[name];
    if (!mod) throw new Error(`Cannot find package '${name}'`);
    return mod;
  });
}

const klass = (methods: Record<string, unknown>) =>
  vi.fn(function (this: Record<string, unknown>) {
    Object.assign(this, methods);
  });

describe("result shapes", () => {
  it("HealthCheckResult.toDict keeps the Python keys, rounding and isoformat", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom(...STATUSES),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.dictionary(fc.string(), fc.oneof(fc.boolean(), fc.integer(), fc.string())),
        (name, status, latencyMs, details) => {
          const d = new HealthCheckResult({ name, status, latencyMs, details }).toDict();
          expect(Object.keys(d)).toEqual([
            "name",
            "status",
            "message",
            "latency_ms",
            "details",
            "checked_at",
          ]);
          expect(d.latency_ms).toBe(pyRound(latencyMs, 2));
          expect(d.message).toBe("");
          expect(d.details).toBe(details);
          expect(d.checked_at).toMatch(ISO);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("OverallHealthResult.toDict collapses duplicate names, last wins", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom<string>("a", "b", "c"), { maxLength: 8 }), (names) => {
        const checks = names.map(
          (name, i) => new HealthCheckResult({ name, status: "healthy", message: String(i) }),
        );
        const d = new OverallHealthResult({ status: "healthy", checks }).toDict();
        expect(Object.keys(d)).toEqual(["status", "total_latency_ms", "checked_at", "checks"]);
        const out = d.checks as Record<string, { message: string }>;
        expect(Object.keys(out).sort()).toEqual([...new Set(names)].sort());
        for (const n of Object.keys(out))
          expect(out[n]?.message).toBe(String(names.lastIndexOf(n)));
      }),
      { numRuns: 50 },
    );
  });
});

describe("HealthCheck.checkAll", () => {
  afterEach(() => vi.useRealTimers());

  it("derives the overall status from the check statuses", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...STATUSES), { maxLength: 6 }),
        async (statuses) => {
          const hc = new HealthCheck();
          hc._checks.clear();
          statuses.forEach((status, i) => {
            hc.registerCheck(`c${i}`, async () => new HealthCheckResult({ name: `c${i}`, status }));
          });
          const result = await hc.checkAll();
          expect(result.status).toBe(expectedOverall(statuses));
          expect(result.checks.map((c) => c.status)).toEqual(statuses);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("times a check out with the Python float rendering and aborts it", async () => {
    vi.useFakeTimers();
    for (const timeout of [10.0, 0.5, 2, 3.25]) {
      const hc = new HealthCheck();
      hc._checks.clear();
      let signal: AbortSignal | undefined;
      hc.registerCheck("slow", (s) => {
        signal = s;
        return new Promise(() => {});
      });
      const pending = hc.checkAll(timeout);
      await vi.advanceTimersByTimeAsync(timeout * 1000);
      const [r] = (await pending).checks;
      expect(r?.name).toBe("slow");
      expect(r?.status).toBe(HealthStatus.UNHEALTHY);
      expect(r?.message).toBe(`Health check timed out after ${pyFloatRepr(timeout)}s`);
      expect(signal?.aborted).toBe(true);
    }
  });

  it("turns a raising check into UNHEALTHY 'Health check failed'", async () => {
    const hc = new HealthCheck();
    hc._checks.clear();
    hc.registerCheck("bad", async () => {
      throw err;
    });
    hc.registerCheck("sync-bad", () => {
      throw err;
    });
    const result = await hc.checkAll();
    expect(result.checks.map((c) => [c.name, c.message])).toEqual([
      ["bad", "Health check failed: boom"],
      ["sync-bad", "Health check failed: boom"],
    ]);
    expect(result.status).toBe(HealthStatus.UNHEALTHY);
  });

  it("registers the default checks in order, milvus or qdrant by VECTOR_STORE_PROVIDER", () => {
    for (const provider of ["milvus", "qdrant"] as const) {
      overrideSettings({ vectorStoreProvider: provider });
      expect([...new HealthCheck()._checks.keys()]).toEqual([
        "redis",
        provider,
        "langfuse",
        "llm",
        "temporal",
        "session_persistence",
      ]);
    }
  });
});

describe("probes", () => {
  const hc = () => new HealthCheck();

  it("report HEALTHY with enabled=false when their service is disabled", async () => {
    overrideSettings({
      sessionEnabled: false,
      memoryEnabled: false,
      langfuseEnabled: false,
      temporalEnabled: false,
    });
    const cases: Array<[Promise<HealthCheckResult>, string]> = [
      [hc().checkRedis(), "Redis disabled (SESSION_ENABLED=false)"],
      [hc().checkQdrant(), "Qdrant disabled (MEMORY_ENABLED=false)"],
      [hc().checkMilvus(), "Milvus disabled (MEMORY_ENABLED=false)"],
      [hc().checkLangfuse(), "Langfuse disabled (LANGFUSE_ENABLED=false)"],
      [hc().checkTemporal(), "Temporal disabled (TEMPORAL_ENABLED=false)"],
      [hc()._checkSessionPersistence(), "Sessions disabled (SESSION_ENABLED=false)"],
    ];
    for (const [p, message] of cases) {
      const r = await p;
      expect([r.status, r.message, r.details.enabled]).toEqual([
        HealthStatus.HEALTHY,
        message,
        false,
      ]);
    }
  });

  it("report a missing optional package", async () => {
    overrideSettings({ sessionEnabled: true, memoryEnabled: true, temporalEnabled: true });
    mockModules({});
    expect((await hc().checkRedis()).message).toBe("redis package not installed");
    expect((await hc().checkQdrant()).message).toBe("qdrant-client package not installed");
    expect((await hc().checkMilvus()).message).toBe(
      "@zilliz/milvus2-sdk-node package not installed. Run: npm install @zilliz/milvus2-sdk-node",
    );
    const t = await hc().checkTemporal();
    expect([t.status, t.details]).toEqual([
      HealthStatus.DEGRADED,
      { enabled: true, installed: false },
    ]);
    expect(t.message.startsWith("temporalio package not installed (")).toBe(true);
  });

  it("redis: connection details on success, error details on failure", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.domain(),
        fc.integer({ min: 1, max: 65535 }),
        fc.stringMatching(/^\d\.\d\.\d{1,2}$/),
        async (host, port, version) => {
          overrideSettings({
            sessionEnabled: true,
            sessionRedisHost: host,
            sessionRedisPort: port,
          });
          const quit = vi.fn(async () => "OK");
          mockModules({
            ioredis: {
              Redis: klass({
                ping: async () => "PONG",
                info: async () => `# Server\r\nredis_version:${version}\r\nos:Linux\r\n`,
                quit,
              }),
            },
          });
          const ok = await hc().checkRedis();
          expect([ok.status, ok.message]).toEqual([
            HealthStatus.HEALTHY,
            "Redis connection successful",
          ]);
          expect(ok.details).toEqual({ enabled: true, host, port, redis_version: version });
          expect(quit).toHaveBeenCalledOnce();

          const disconnect = vi.fn();
          mockModules({
            ioredis: { Redis: klass({ ping: async () => Promise.reject(err), disconnect }) },
          });
          const bad = await hc().checkRedis();
          expect([bad.status, bad.message]).toEqual([
            HealthStatus.UNHEALTHY,
            "Redis connection failed: boom",
          ]);
          expect(bad.details).toEqual({ host, port, error: "boom" });
          expect(disconnect).toHaveBeenCalled();
        },
      ),
      { numRuns: 10 },
    );
  });

  it("qdrant and milvus: collection count on success, error on failure", async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: 20 }), fc.domain(), async (n, host) => {
        overrideSettings({
          memoryEnabled: true,
          qdrantHost: host,
          qdrantPort: 6333,
          milvusUri: null,
          milvusHost: host,
          milvusPort: 19530,
        });
        const items = Array.from({ length: n }, (_, i) => ({ name: `c${i}` }));
        mockModules({
          "@qdrant/js-client-rest": {
            QdrantClient: klass({ getCollections: async () => ({ collections: items }) }),
          },
          "@zilliz/milvus2-sdk-node": {
            MilvusClient: klass({
              showCollections: async () => ({ data: items }),
              closeConnection: async () => {},
            }),
          },
        });
        const q = await hc().checkQdrant();
        expect([q.message, q.details]).toEqual([
          "Qdrant connection successful",
          { enabled: true, host, port: 6333, collection_count: n },
        ]);
        const m = await hc().checkMilvus();
        const uri = `http://${host}:19530`;
        expect([m.message, m.details]).toEqual([
          "Milvus connection successful",
          { enabled: true, uri, collection_count: n },
        ]);

        mockModules({
          "@qdrant/js-client-rest": {
            QdrantClient: klass({ getCollections: async () => Promise.reject(err) }),
          },
          "@zilliz/milvus2-sdk-node": {
            MilvusClient: klass({ showCollections: async () => Promise.reject(err) }),
          },
        });
        const qb = await hc().checkQdrant();
        expect([qb.status, qb.message, qb.details]).toEqual([
          HealthStatus.UNHEALTHY,
          "Qdrant connection failed: boom",
          { host, port: 6333, error: "boom" },
        ]);
        const mb = await hc().checkMilvus();
        expect([mb.message, mb.details]).toEqual([
          "Milvus connection failed: boom",
          { uri, error: "boom" },
        ]);
      }),
      { numRuns: 10 },
    );
  });

  it("checkVectorStore dispatches on VECTOR_STORE_PROVIDER", async () => {
    overrideSettings({ memoryEnabled: false });
    for (const provider of ["milvus", "qdrant"] as const) {
      overrideSettings({ vectorStoreProvider: provider });
      expect((await hc().checkVectorStore()).details).toEqual({ enabled: false });
      expect((await hc().checkVectorStore()).message.toLowerCase().startsWith(provider)).toBe(true);
    }
  });

  it("langfuse: credentials, auth result and failure", async () => {
    overrideSettings({ langfuseEnabled: true, langfusePublicKey: "", langfuseSecretKey: "" });
    const missing = await hc().checkLangfuse();
    expect([missing.status, missing.message, missing.details]).toEqual([
      HealthStatus.DEGRADED,
      "Langfuse credentials not configured",
      { enabled: true, configured: false },
    ]);

    overrideSettings({
      langfusePublicKey: "pk-test",
      langfuseSecretKey: "sk-test",
      langfuseHost: "http://lf.test",
    });
    const auth = vi.spyOn(healthInternals, "langfuseAuthCheck");
    auth.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(err);
    const ok = await hc().checkLangfuse();
    expect([ok.status, ok.message, ok.details]).toEqual([
      HealthStatus.HEALTHY,
      "Langfuse authentication successful",
      { enabled: true, configured: true, host: "http://lf.test" },
    ]);
    const denied = await hc().checkLangfuse();
    expect([denied.status, denied.message, denied.details]).toEqual([
      HealthStatus.UNHEALTHY,
      "Langfuse authentication failed",
      { enabled: true, host: "http://lf.test" },
    ]);
    const failed = await hc().checkLangfuse();
    expect([failed.message, failed.details]).toEqual([
      "Langfuse connection failed: boom",
      { host: "http://lf.test", error: "boom" },
    ]);
  });

  it("llm: key flags, default model and limits", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
        async ([o, a, g, z]) => {
          overrideSettings({
            openaiApiKey: o ? "k" : null,
            anthropicApiKey: a ? "k" : null,
            geminiApiKey: g ? "k" : null,
            azureApiKey: z ? "k" : null,
            defaultLlmModel: "gpt-4o",
          });
          const r = await hc().checkLlm();
          const keys = { openai: o, anthropic: a, gemini: g, azure: z };
          if (!(o || a || g || z)) {
            expect([r.status, r.message, r.details]).toEqual([
              HealthStatus.DEGRADED,
              "No LLM API keys configured",
              keys,
            ]);
          } else {
            expect([r.status, r.message]).toEqual([
              HealthStatus.HEALTHY,
              "LLM configured with model: gpt-4o",
            ]);
            expect(r.details).toMatchObject({ default_model: "gpt-4o", ...keys });
            expect(typeof r.details.max_tokens).toBe("number");
          }
        },
      ),
      { numRuns: 16 },
    );
  });

  it("temporal: connects, closes, and reports failures", async () => {
    overrideSettings({
      temporalEnabled: true,
      temporalHost: "t.test:7233",
      temporalNamespace: "ns",
    });
    const close = vi.fn(async () => {});
    const connect = vi.fn(async () => ({ close }));
    mockModules({ "@temporalio/client": { Connection: { connect } } });
    const ok = await hc().checkTemporal();
    expect([ok.status, ok.message, ok.details]).toEqual([
      HealthStatus.HEALTHY,
      "Temporal connection successful",
      { enabled: true, host: "t.test:7233", namespace: "ns" },
    ]);
    expect(connect).toHaveBeenCalledWith({ address: "t.test:7233" });
    expect(close).toHaveBeenCalledOnce();

    connect.mockRejectedValueOnce(err);
    const bad = await hc().checkTemporal();
    expect([bad.status, bad.message, bad.details]).toEqual([
      HealthStatus.UNHEALTHY,
      "Temporal connection failed: boom",
      { host: "t.test:7233", namespace: "ns", error: "boom" },
    ]);
  });

  describe("session_persistence", () => {
    beforeEach(() => resetContainer());
    afterEach(() => resetContainer());

    it("reports UNKNOWN when the container cannot be read", async () => {
      overrideSettings({ sessionEnabled: true });
      const c = getContainer();
      vi.spyOn(c, "hasSessionClient").mockImplementation(() => {
        throw err;
      });
      const r = await hc()._checkSessionPersistence();
      expect([r.status, r.message]).toEqual([
        HealthStatus.UNKNOWN,
        "Could not determine session persistence state: boom",
      ]);
    });

    it("reports not initialized without creating the client", async () => {
      overrideSettings({ sessionEnabled: true });
      const r = await hc()._checkSessionPersistence();
      expect([r.message, r.details]).toEqual([
        "Session client not initialized yet",
        { enabled: true, persistence_degraded: false, initialized: false },
      ]);
      expect(getContainer().hasSessionClient()).toBe(false);
    });
  });
});
