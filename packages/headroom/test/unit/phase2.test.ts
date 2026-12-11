// Ported from tests/unit/llm/test_headroom_phase2.py @ continuum 2.1.0 (fa2f7de)
import { ContextVar, getLogger } from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CompressionStats,
  enterRunCompressor,
  exitRunCompressor,
  getHeadroomCompressor,
  type HeadroomBackend,
  HeadroomClient,
  HeadroomCompressor,
  HeadroomHTTPError,
  type HeadroomMessage,
  RETRIEVE_TOOL,
  RETRIEVE_TOOL_NAME,
  resetHeadroomCompressor,
  useRunCompressorIfEnabled,
} from "../../src/index.js";

const RUNS = { numRuns: 25 };

// The role-effect INFO log builds a tokenizer (seconds on a cold start); role-effect.test.ts covers it.
const compressorLog = getLogger("continuum.llm.headroom.compressor");
let savedLevel = compressorLog.level;
beforeAll(() => {
  savedLevel = compressorLog.level;
  compressorLog.setLevel("WARNING");
});
afterAll(() => {
  compressorLog.level = savedLevel;
});
const HASH = "7e443033ad1ff3f9ca0b8c49";
const hash = fc.stringMatching(/^[0-9a-f]{24}$/);

function backend(retrieve: () => Promise<string>) {
  return {
    compress: vi.fn<HeadroomBackend["compress"]>(),
    retrieve: vi.fn<HeadroomBackend["retrieve"]>(retrieve),
    aclose: vi.fn(async () => {}),
  };
}

describe("TestResolveRetrieve", () => {
  it("test_authorized_hash_returns_original", async () => {
    await fc.assert(
      fc.asyncProperty(hash, fc.string(), fc.option(fc.string()), async (h, original, query) => {
        const client = backend(async () => original);
        const c = new HeadroomCompressor(client, true);
        c._issuedHashes.add(h);
        expect(await c.resolveRetrieve(h, query)).toBe(original);
        expect(client.retrieve).toHaveBeenCalledExactlyOnceWith(h, query);
      }),
      RUNS,
    );
  });

  it("test_unissued_hash_rejected_without_sidecar_call", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(hash, { maxLength: 3 }), fc.string(), async (issued, forged) => {
        fc.pre(!issued.includes(forged));
        const client = backend(async () => "secret");
        const c = new HeadroomCompressor(client, true);
        for (const h of issued) c._issuedHashes.add(h);
        const result = await c.resolveRetrieve(forged);
        expect(result).toContain("not issued");
        expect(client.retrieve).not.toHaveBeenCalled();
      }),
      RUNS,
    );
  });

  it("test_sidecar_error_fails_open_with_guidance", async () => {
    const c = new HeadroomCompressor(
      backend(async () => {
        throw new TypeError("fetch failed");
      }),
      true,
    );
    c._issuedHashes.add(HASH);
    const result = await c.resolveRetrieve(HASH);
    expect(result).toContain("retrieval failed");
    expect(result).toContain("re-run");
  });

  it("test_never_raises", async () => {
    const errors = fc.constantFrom<unknown>(
      new Error("boom"),
      new HeadroomHTTPError(404, "u"),
      "a string",
      null,
    );
    await fc.assert(
      fc.asyncProperty(hash, errors, async (h, err) => {
        const c = new HeadroomCompressor(
          backend(async () => {
            throw err;
          }),
          false,
        );
        c._issuedHashes.add(h);
        expect(typeof (await c.resolveRetrieve(h))).toBe("string");
      }),
      RUNS,
    );
  });
});

describe("TestStartupRegistration", () => {
  it("test_retrieve_tool_schema_shape", () => {
    const fn = RETRIEVE_TOOL.function as {
      name: string;
      parameters: { properties: Record<string, unknown>; required: string[] };
    };
    expect(fn.name).toBe(RETRIEVE_TOOL_NAME);
    expect(fn.parameters.properties).toHaveProperty("hash");
    expect(fn.parameters.required).toEqual(["hash"]);
  });
});

const ORIGINAL_LOG = `${"line1\n".repeat(5000)}NEEDLE-XYZ`;

function retrieveConversation(toolName = RETRIEVE_TOOL_NAME): HeadroomMessage[] {
  return [
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "r1", type: "function", function: { name: toolName, arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "r1", content: ORIGINAL_LOG },
  ];
}

function crushing(out: HeadroomMessage[]): HeadroomBackend {
  return {
    compress: vi.fn(async () => [
      out,
      new CompressionStats(100, 1, 99, 0.01, ["router:log:0.00"]),
      [],
    ]),
    retrieve: vi.fn(),
    aclose: vi.fn(async () => {}),
  } as unknown as HeadroomBackend;
}

describe("TestRetrieveResultProtection", () => {
  it("test_retrieve_result_content_restored_after_compression", async () => {
    const original = retrieveConversation();
    const crushed = original.map((m) => ({ ...m }));
    crushed[2] = { ...crushed[2], content: "[5001 lines compressed to 2]" };
    const out = await new HeadroomCompressor(crushing(crushed), true).apply(original, "gpt-4o");
    expect(out[2]?.content).toBe(ORIGINAL_LOG);
    expect(out[2]?.content).toContain("NEEDLE-XYZ");
  });

  it("test_restore_is_tool_call_id_keyed_not_positional", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray([0, 1, 2], { minLength: 3, maxLength: 3 }),
        fc.string(),
        async (order, crushedText) => {
          const original = retrieveConversation();
          const crushed = [
            { ...original[0] },
            { ...original[1] },
            { role: "tool", tool_call_id: "r1", content: crushedText },
          ];
          const reordered = order.map((i) => crushed[i] as HeadroomMessage);
          const out = await new HeadroomCompressor(crushing(reordered), true).apply(
            original,
            "gpt-4o",
          );
          const restored = out.find((m) => m.tool_call_id === "r1");
          expect(restored?.content).toBe(ORIGINAL_LOG);
          // every other message is left as the sidecar returned it
          expect(out.filter((m) => m.tool_call_id !== "r1")).toEqual(
            reordered.filter((m) => m.tool_call_id !== "r1"),
          );
        },
      ),
      RUNS,
    );
  });

  it("test_normal_tool_results_still_compressed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((s) => s !== RETRIEVE_TOOL_NAME),
        fc.string(),
        async (name, crushedText) => {
          const original = retrieveConversation(name);
          const crushed = original.map((m) => ({ ...m }));
          crushed[2] = { ...crushed[2], content: crushedText };
          const out = await new HeadroomCompressor(crushing(crushed), true).apply(
            original,
            "gpt-4o",
          );
          expect(out[2]?.content).toBe(crushedText);
        },
      ),
      RUNS,
    );
  });
});

describe("TestPerRunIsolation", () => {
  afterEach(() => resetHeadroomCompressor());

  /** A real endpoint-mode client whose fetch is a spy, so only the scoping is exercised. */
  function mockClient(): ReturnType<typeof vi.fn> {
    overrideSettings({ headroomEnabled: true, headroomMode: "endpoint" });
    const fetchSpy = vi.fn(async () => Response.json({ original_content: "x" }));
    vi.stubGlobal("fetch", fetchSpy);
    resetHeadroomCompressor();
    return fetchSpy;
  }

  it("test_sequential_runs_get_distinct_compressors", () => {
    mockClient();
    const c1 = useRunCompressorIfEnabled(() => getHeadroomCompressor());
    const c2 = useRunCompressorIfEnabled(() => getHeadroomCompressor());
    expect(c1).not.toBe(c2);
    expect(c1._client).toBeInstanceOf(HeadroomClient);
    expect(c1._client).toBe(c2._client); // the backend is process-global
  });

  it("test_nested_scope_inherits_same_compressor", () => {
    mockClient();
    useRunCompressorIfEnabled(() => {
      const outer = getHeadroomCompressor();
      const inner = useRunCompressorIfEnabled(() => {
        const c = getHeadroomCompressor();
        c._issuedHashes.add(HASH);
        return c;
      });
      expect(getHeadroomCompressor()).toBe(outer);
      expect(outer._issuedHashes.has(HASH)).toBe(true);
      expect(inner).toBe(outer);
    });
  });

  it("test_outside_run_uses_stable_global_fallback", () => {
    mockClient();
    expect(getHeadroomCompressor()).toBe(getHeadroomCompressor());
  });

  it("test_finished_run_is_readable_as_global_for_observability", async () => {
    mockClient();
    for (const isAsync of [false, true]) {
      const runComp = await useRunCompressorIfEnabled(async () => {
        if (isAsync) await Promise.resolve();
        const c = getHeadroomCompressor();
        c._issuedHashes.add(HASH);
        return c;
      });
      expect(getHeadroomCompressor()).toBe(runComp);
      expect(getHeadroomCompressor().issuedHashes.has(HASH)).toBe(true);
    }
  });

  it("test_disabled_headroom_does_not_bind", () => {
    overrideSettings({ headroomEnabled: false });
    resetHeadroomCompressor();
    expect(enterRunCompressor()).toBeNull();
    expect(useRunCompressorIfEnabled(() => getHeadroomCompressor())).toBe(getHeadroomCompressor());
  });

  it("test_bind_failure_is_fail_safe_not_raising", () => {
    // Local mode under fail-closed: building the backend throws, so binding fails.
    overrideSettings({ headroomEnabled: true, headroomMode: "local", headroomFailOpen: false });
    resetHeadroomCompressor();
    expect(enterRunCompressor()).toBeNull();
    expect(useRunCompressorIfEnabled(() => "ran")).toBe("ran");
  });

  it("test_concurrent_runs_have_isolated_issued_hashes", async () => {
    mockClient();
    const a = "a".repeat(24);
    const b = "b".repeat(24);
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const results: Record<string, [boolean, boolean]> = {};
    const one = (tag: string, mine: string, theirs: string): Promise<void> =>
      useRunCompressorIfEnabled(async () => {
        const comp = getHeadroomCompressor();
        comp._issuedHashes.add(mine);
        if (++arrived === 2) release();
        await barrier; // both have added before anyone checks
        results[tag] = [comp._issuedHashes.has(mine), comp._issuedHashes.has(theirs)];
      });
    await Promise.all([one("A", a, b), one("B", b, a)]);
    expect(results.A).toEqual([true, false]);
    expect(results.B).toEqual([true, false]);
  });

  it("test_global_fallback_does_not_deadlock", () => {
    // JS has no lock (spec 03 section 4.9); the fallback is still built once and stays stable.
    overrideSettings({ headroomEnabled: true, headroomMode: "endpoint" });
    resetHeadroomCompressor();
    const c1 = getHeadroomCompressor();
    expect(getHeadroomCompressor()).toBe(c1);
  });

  it("test_hash_from_one_run_rejected_in_another", async () => {
    const fetchSpy = mockClient();
    useRunCompressorIfEnabled(() => getHeadroomCompressor()._issuedHashes.add(HASH));
    const result = await useRunCompressorIfEnabled(() =>
      getHeadroomCompressor().resolveRetrieve(HASH),
    );
    expect(result).toContain("not issued");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("test_enter_exit_tokens_restore_and_tolerate_foreign_context", async () => {
    mockClient();
    // A throwaway scope, so set() below cannot leak into later tests.
    await new ContextVar("scope").run(1, async () => {
      const token = enterRunCompressor();
      expect(token).not.toBeNull();
      const bound = getHeadroomCompressor();
      expect(enterRunCompressor()).toBeNull(); // nested: keeps the run's compressor
      exitRunCompressor(token);
      expect(getHeadroomCompressor()).toBe(bound); // finished run is the fallback
      // a token from another async context is tolerated (abandoned stream)
      const foreign = await (async () => {
        await Promise.resolve();
        return enterRunCompressor();
      })();
      expect(() => exitRunCompressor(foreign)).not.toThrow();
      exitRunCompressor(null);
    });
  });
});
