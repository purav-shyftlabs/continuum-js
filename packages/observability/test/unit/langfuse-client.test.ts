// TS-only: LangfuseClient against a fake `langfuse` module (spec 06 §5.3, 06-WP2 acceptance).
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObservabilityConfig, type ObservabilityConfigInput } from "../../src/config.js";
import {
  _resetLangfuseLoader,
  ensureLangfuseLoaded,
  LangfuseClient,
} from "../../src/providers/langfuse-client.js";
import { FakeLangfuse } from "./fake-langfuse.js";

vi.mock("langfuse", async () => ({ Langfuse: (await import("./fake-langfuse.js")).FakeLangfuse }));

const KEYS = { enabled: true, public_key: "pk-lf-test", secret_key: "sk-lf-test" };

function client(fields: ObservabilityConfigInput = {}): [LangfuseClient, FakeLangfuse] {
  const c = new LangfuseClient(new ObservabilityConfig({ ...KEYS, ...fields }));
  return [c, FakeLangfuse.instances.at(-1) as FakeLangfuse];
}

const rate = fc.double({ min: 0, max: 1, noNaN: true });
const roll = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const key = fc.stringMatching(/^[a-z_]{1,8}$/).filter((k) => k !== "__proto__");
const dict = fc.dictionary(key, fc.oneof(fc.string(), fc.integer(), fc.boolean()), { maxKeys: 4 });
const tags = fc.array(fc.string({ maxLength: 5 }), { maxLength: 3 });

beforeAll(async () => {
  expect(await ensureLangfuseLoaded()).toBe(true);
});
beforeEach(() => {
  FakeLangfuse.instances = [];
});

describe("sampling", () => {
  it("applies to trace only: random() < sample_rate", () => {
    fc.assert(
      fc.property(rate, roll, (sampleRate, r) => {
        const [c, sdk] = client({ sample_rate: sampleRate });
        vi.spyOn(Math, "random").mockReturnValue(r);
        const sampled = r < sampleRate;
        expect(c.trace("t") !== null).toBe(sampled);
        expect(sdk.trace).toHaveBeenCalledTimes(sampled ? 1 : 0);
        expect(c.span({ name: "s" })).not.toBeNull();
        expect(c.generation({ name: "g" })).not.toBeNull();
        expect(c.event({ name: "e" })).not.toBeNull();
        expect(c.score({ trace_id: "t", name: "n", value: r })).not.toBeNull();
        vi.restoreAllMocks();
      }),
    );
  });
});

describe("trace", () => {
  it("merges default tags/metadata; environment then caller metadata win", () => {
    fc.assert(
      fc.property(tags, tags, dict, dict, fc.string(), (dt, t, dm, m, env) => {
        const [c, sdk] = client({ default_tags: dt, default_metadata: dm, environment: env });
        c.trace("n", { tags: t, metadata: m, user_id: "u", public: true });
        const body = sdk.trace.mock.calls[0]?.[0] as Record<string, unknown>;
        const all = [...dt, ...t];
        expect(body.tags).toEqual(all.length > 0 ? all : undefined);
        expect(body.metadata).toEqual({ ...dm, environment: env, ...m });
        expect(Object.keys(body.metadata as object)).toEqual(
          Object.keys({ ...dm, environment: env, ...m }),
        );
        expect(body).toMatchObject({ name: "n", userId: "u", public: true });
        expect(Object.values(body)).not.toContain(null);
      }),
    );
  });

  it("passes release and defaults public to false", () => {
    fc.assert(
      fc.property(fc.option(fc.string({ minLength: 1 }), { nil: null }), (release) => {
        const [c, sdk] = client({ release });
        c.trace("n");
        const body = sdk.trace.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(body.public).toBe(false);
        expect(body.release).toBe(release ?? undefined);
        expect("sessionId" in body).toBe(false);
      }),
    );
  });
});

describe("boundary renames", () => {
  it("maps snake_case options to the SDK's camelCase and drops nulls", () => {
    fc.assert(
      fc.property(fc.string(), fc.option(fc.string(), { nil: null }), (tid, pid) => {
        const [c, sdk] = client();
        c.span({ trace_id: tid, parent_observation_id: pid, name: "s" });
        c.event({ trace_id: tid, parent_observation_id: pid, name: "e", level: "ERROR" });
        c.generation({
          trace_id: tid,
          name: "g",
          model_parameters: { t: 1 },
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
        });
        c.score({ trace_id: tid, observation_id: pid, name: "n", value: 1, data_type: "NUMERIC" });
        const parent = pid === null ? {} : { parentObservationId: pid };
        expect(sdk.span.mock.calls[0]?.[0]).toEqual({
          traceId: tid,
          ...parent,
          name: "s",
          level: "DEFAULT",
        });
        expect(sdk.event.mock.calls[0]?.[0]).toEqual({
          traceId: tid,
          ...parent,
          name: "e",
          level: "ERROR",
        });
        expect(sdk.generation.mock.calls[0]?.[0]).toEqual({
          traceId: tid,
          name: "g",
          modelParameters: { t: 1 },
          level: "DEFAULT",
          usage: { input: 3, output: 4, total: 7, unit: "TOKENS" },
        });
        expect(sdk.score.mock.calls[0]?.[0]).toEqual({
          traceId: tid,
          ...(pid === null ? {} : { observationId: pid }),
          name: "n",
          value: 1,
          dataType: "NUMERIC",
        });
      }),
    );
  });
});

describe("initialize", () => {
  it("passes explicit options: seconds become ms, no sampleRate, debug() when set", () => {
    fc.assert(
      fc.property(fc.nat(600), fc.nat(1000), fc.boolean(), (interval, at, debug) => {
        const [, sdk] = client({ flush_interval: interval, flush_at: at, debug, host: "http://h" });
        expect(sdk.options).toEqual({
          baseUrl: "http://h",
          flushInterval: interval * 1000,
          flushAt: at,
          publicKey: KEYS.public_key,
          secretKey: KEYS.secret_key,
          enabled: true,
        });
        expect(sdk.debug).toHaveBeenCalledTimes(debug ? 1 : 0);
      }),
    );
  });

  it("not configured: final, no SDK client, info log", () => {
    const logs = captureLogs();
    const c = new LangfuseClient(new ObservabilityConfig({ enabled: false }));
    expect(c.isEnabled).toBe(false);
    expect(c.initialize()).toBe(false);
    expect(FakeLangfuse.instances).toHaveLength(0);
    expect(logs.text()).toContain(
      "Langfuse not configured. Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY.",
    );
  });

  it("a constructor error is logged and retryable", () => {
    const logs = captureLogs();
    FakeLangfuse.throwOnce = new Error("boom");
    const c = new LangfuseClient(new ObservabilityConfig(KEYS));
    expect(c.isEnabled).toBe(false);
    expect(logs.text()).toContain("Failed to initialize Langfuse: boom");
    expect(c.initialize()).toBe(true);
    expect(c.isEnabled).toBe(true);
    expect(c.initialize()).toBe(true); // once initialized, no new SDK client
    expect(FakeLangfuse.instances).toHaveLength(1);
  });

  it("missing package: error log, final", async () => {
    const logs = captureLogs();
    _resetLangfuseLoader();
    vi.doMock("langfuse", () => {
      throw new Error("Cannot find package 'langfuse'");
    });
    expect(await ensureLangfuseLoaded()).toBe(false);
    const c = new LangfuseClient(new ObservabilityConfig(KEYS));
    vi.doMock("langfuse", () => ({ Langfuse: FakeLangfuse }));
    _resetLangfuseLoader();
    expect(await ensureLangfuseLoaded()).toBe(true);
    expect(c.initialize()).toBe(false); // not retried even though the package is back
    expect(logs.text()).toContain("Langfuse package not installed. Run: npm install langfuse");
  });

  it("import still pending: retryable once loaded", async () => {
    _resetLangfuseLoader();
    const c = new LangfuseClient(new ObservabilityConfig(KEYS));
    expect(c.isEnabled).toBe(false);
    await ensureLangfuseLoaded();
    expect(c.initialize()).toBe(true);
  });

  it("never logs the key pair", () => {
    const logs = captureLogs();
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{12,24}$/), (secret) => {
        logs.records.length = 0;
        new LangfuseClient(
          new ObservabilityConfig({
            ...KEYS,
            public_key: `pk-${secret}`,
            secret_key: `sk-${secret}`,
          }),
        );
        const lines = logs.text();
        expect(lines.some((l) => l.includes("Langfuse initialized"))).toBe(true);
        expect(lines.filter((l) => l.includes(secret))).toEqual([]);
      }),
    );
  });
});

describe("errors", () => {
  it("SDK exceptions are logged with the Python text and return null", async () => {
    const logs = captureLogs();
    const [c, sdk] = client();
    sdk.span.mockImplementation(() => {
      throw new Error("s-err");
    });
    sdk.getDataset.mockRejectedValue(new Error("d-err"));
    expect(c.span({ name: "x" })).toBeNull();
    expect(await c.getDataset("x")).toBeNull();
    expect(logs.text()).toEqual(
      expect.arrayContaining(["Failed to create span: s-err", "Failed to get dataset: d-err"]),
    );
  });

  it("disabled client returns null without calling the SDK", async () => {
    const c = new LangfuseClient(new ObservabilityConfig({ enabled: false }));
    expect(c.trace("t")).toBeNull();
    expect(c.span({ name: "s" })).toBeNull();
    expect(await c.getPrompt("p")).toBeNull();
    expect(await c.authCheck()).toBe(false);
  });
});

describe("prompts and datasets", () => {
  it("createPrompt: is_active adds production once; labels=None or a chat prompt fails (Python v2)", async () => {
    await fc.assert(
      fc.asyncProperty(tags, fc.boolean(), async (labels, active) => {
        const [c, sdk] = client();
        await c.createPrompt("p", "text", { labels, is_active: active });
        const body = sdk.createPrompt.mock.calls[0]?.[0] as Record<string, unknown>;
        const want = active && !labels.includes("production") ? [...labels, "production"] : labels;
        expect(body).toEqual({ name: "p", prompt: "text", labels: want, config: {}, type: "text" });
        expect(await c.createPrompt("p", "text")).toBeNull();
        expect(await c.createPrompt("p", [{ role: "user", content: "x" }], { labels })).toBeNull();
        expect(sdk.createPrompt).toHaveBeenCalledTimes(1);
      }),
    );
  });

  it("getPrompt passes version and options; version with label fails", async () => {
    const [c, sdk] = client();
    await c.getPrompt("p", { version: 2 });
    await c.getPrompt("p", { label: "prod", cache_ttl_seconds: 5 });
    expect(sdk.getPrompt.mock.calls).toEqual([
      ["p", 2, { cacheTtlSeconds: 60 }],
      ["p", undefined, { label: "prod", cacheTtlSeconds: 5 }],
    ]);
    expect(await c.getPrompt("p", { version: 1, label: "x" })).toBeNull();
    expect(sdk.getPrompt).toHaveBeenCalledTimes(2);
  });

  it("datasets map their option names", async () => {
    const [c, sdk] = client();
    await c.createDataset("d", { description: "x" });
    await c.createDatasetItem("d", { input: 1, expected_output: 2 });
    expect(sdk.createDataset).toHaveBeenCalledWith({ name: "d", description: "x" });
    expect(sdk.createDatasetItem).toHaveBeenCalledWith({
      datasetName: "d",
      input: 1,
      expectedOutput: 2,
    });
  });
});

describe("flush and shutdown", () => {
  it("shutdown flushes, shuts down, then allows re-initialization", async () => {
    const [c, sdk] = client();
    await c.shutdown();
    expect(sdk.flushAsync).toHaveBeenCalledTimes(1);
    expect(sdk.shutdownAsync).toHaveBeenCalledTimes(1);
    expect(c.isEnabled).toBe(false);
    expect(c.client).toBeNull();
    expect(c.initialize()).toBe(true);
    expect(FakeLangfuse.instances).toHaveLength(2);
  });

  it("flush errors are logged, not thrown", async () => {
    const logs = captureLogs();
    const [c, sdk] = client();
    sdk.flushAsync.mockRejectedValue(new Error("down"));
    await c.flush();
    expect(logs.text()).toContain("Failed to flush Langfuse: down");
  });
});

describe("authCheck", () => {
  it("is true only for a 2xx with at least one project, with Basic auth", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.nat(3), async (ok, projects) => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
          new Response(JSON.stringify({ data: Array(projects).fill({}) }), {
            status: ok ? 200 : 401,
          }),
        );
        const [c] = client({ host: "http://lf:3000" });
        expect(await c.authCheck()).toBe(ok && projects > 0);
        const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
        expect(String(url)).toBe("http://lf:3000/api/public/projects");
        expect((init.headers as Record<string, string>).Authorization).toBe(
          `Basic ${btoa(`${KEYS.public_key}:${KEYS.secret_key}`)}`,
        );
        fetch.mockRestore();
      }),
    );
  });

  it("network errors give false", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const [c] = client();
    expect(await c.authCheck()).toBe(false);
  });
});
