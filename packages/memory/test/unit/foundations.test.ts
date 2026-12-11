// TS-only: spec 05 §3.7 error table, §4.6 camelCase mem0 rows, §4.8 capability flag, §4.9
// MemoryNotFoundError, the datetime coercion and `await using` on providers.
import { ErrorCategory, ErrorSeverity, OrchestratorError } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  BaseMemoryProvider,
  ContinuumMemoryError,
  coerceDatetime,
  MemoryAddError,
  MemoryConfigurationError,
  MemoryConnectionError,
  MemoryDeleteError,
  MemoryEntry,
  MemoryError,
  MemoryIdentifierError,
  MemoryMetadata,
  MemoryNotEnabledError,
  MemoryNotFoundError,
  MemorySearchError,
  MemoryUpdateError,
} from "../../src/index.js";

const { INTERNAL, CONFIGURATION, NETWORK, VALIDATION } = ErrorCategory;
const { LOW, MEDIUM, HIGH } = ErrorSeverity;

// class, code, category, severity, default message, extra context [option, key]
const TABLE = [
  [MemoryError, "MEMORY_ERROR", INTERNAL, MEDIUM, "Memory operation failed", []],
  [
    MemoryConfigurationError,
    "MEMORY_CONFIG_ERROR",
    CONFIGURATION,
    HIGH,
    "Memory configuration error",
    [["configKey", "config_key"]],
  ],
  [MemoryNotEnabledError, "MEMORY_NOT_ENABLED", CONFIGURATION, LOW, "Memory is not enabled", []],
  [
    MemoryConnectionError,
    "MEMORY_CONNECTION_ERROR",
    NETWORK,
    HIGH,
    "Failed to connect to vector store",
    [
      ["vectorStore", "vector_store"],
      ["host", "host"],
    ],
  ],
  [
    MemorySearchError,
    "MEMORY_SEARCH_ERROR",
    INTERNAL,
    MEDIUM,
    "Memory search failed",
    [["query", "query"]],
  ],
  [MemoryAddError, "MEMORY_ADD_ERROR", INTERNAL, MEDIUM, "Failed to add memory", []],
  [
    MemoryDeleteError,
    "MEMORY_DELETE_ERROR",
    INTERNAL,
    MEDIUM,
    "Failed to delete memory",
    [["memoryId", "memory_id"]],
  ],
  [
    MemoryUpdateError,
    "MEMORY_UPDATE_ERROR",
    INTERNAL,
    MEDIUM,
    "Failed to update memory",
    [["memoryId", "memory_id"]],
  ],
  [
    MemoryIdentifierError,
    "MEMORY_IDENTIFIER_ERROR",
    VALIDATION,
    MEDIUM,
    "Invalid or missing memory identifiers",
    [
      ["requiredIdentifier", "required_identifier"],
      ["isolationLevel", "isolation_level"],
    ],
  ],
  [
    MemoryNotFoundError,
    "MEMORY_NOT_FOUND",
    VALIDATION,
    MEDIUM,
    "Memory not found",
    [["memoryId", "memory_id"]],
  ],
] as const;

describe("memory errors", () => {
  it.each(TABLE)(
    "%o has its code, category, severity and default message",
    (Cls, code, cat, sev, msg) => {
      const e = new Cls();
      expect(e).toBeInstanceOf(MemoryError);
      expect(e).toBeInstanceOf(OrchestratorError);
      expect(e.name).toBe(Cls.name);
      expect([e.errorCode, e.category, e.severity, e.message]).toEqual([code, cat, sev, msg]);
    },
  );

  it("adds a context key only when its value is truthy, after caller context", () => {
    const value = fc.option(fc.string({ maxLength: 8 }), { nil: undefined });
    const base = fc.dictionary(fc.stringMatching(/^ctx_\w{1,6}$/), fc.string(), { maxKeys: 3 });
    for (const [Cls, , , , , extras] of TABLE) {
      fc.assert(
        fc.property(
          fc.array(value, { minLength: 2, maxLength: 2 }),
          base,
          fc.string(),
          (vals, ctx, m) => {
            const opts: Record<string, unknown> = { context: { ...ctx } };
            extras.forEach(([opt], i) => {
              opts[opt] = vals[i];
            });
            const e = new (Cls as typeof MemoryError)(m, opts);
            const want: Record<string, unknown> = { ...ctx };
            extras.forEach(([, k], i) => {
              if (vals[i]) want[k] = vals[i];
            });
            expect(e.context).toEqual(want);
            expect(e.message).toBe(m || Cls.defaultMessage);
          },
        ),
      );
    }
  });

  it("ContinuumMemoryError aliases MemoryError", () => {
    expect(ContinuumMemoryError).toBe(MemoryError);
    expect(new MemoryNotFoundError()).toBeInstanceOf(ContinuumMemoryError);
  });

  it("keeps the original error as cause", () => {
    fc.assert(
      fc.property(fc.string(), (m) => {
        const cause = new Error(m);
        const e = new MemoryUpdateError("x", { originalError: cause, memoryId: "m" });
        expect([e.originalError, e.cause]).toEqual([cause, cause]);
      }),
    );
  });
});

describe("MemoryEntry.fromMem0Result key casing", () => {
  const v = fc.string({ minLength: 1, maxLength: 12 });
  const fields = [
    ["user_id", "userId", "userId"],
    ["agent_id", "agentId", "agentId"],
    ["run_id", "runId", "conversationId"],
    ["created_at", "createdAt", "createdAt"],
    ["updated_at", "updatedAt", "updatedAt"],
  ] as const;

  it("reads camelCase keys and prefers snake_case when both are set", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(v, v, fc.boolean()), { minLength: 5, maxLength: 5 }),
        (vals) => {
          const row: Record<string, unknown> = { id: "m", memory: "x" };
          fields.forEach(([snake, camel], i) => {
            const [a, b, both] = vals[i] as [string, string, boolean];
            row[camel] = b;
            if (both) row[snake] = a;
          });
          const entry = MemoryEntry.fromMem0Result(row) as unknown as Record<string, unknown>;
          fields.forEach(([, , prop], i) => {
            const [a, b, both] = vals[i] as [string, string, boolean];
            expect(entry[prop]).toBe(coerceDatetime(both ? a : b));
          });
        },
      ),
    );
  });
});

describe("coerceDatetime", () => {
  const p2 = (n: number): string => String(n).padStart(2, "0");
  const iso = fc
    .record({
      y: fc.integer({ min: 1, max: 9999 }),
      mo: fc.integer({ min: 1, max: 12 }),
      d: fc.integer({ min: 1, max: 28 }),
      h: fc.integer({ min: 0, max: 23 }),
      mi: fc.integer({ min: 0, max: 59 }),
      s: fc.integer({ min: 0, max: 59 }),
      us: fc.integer({ min: 0, max: 999_999 }),
      tz: fc.constantFrom("", "Z", "+00:00", "-07:00", "+05:30", "+0530"),
    })
    .map(
      ({ y, mo, d, h, mi, s, us, tz }) =>
        `${String(y).padStart(4, "0")}-${p2(mo)}-${p2(d)}T${p2(h)}:${p2(mi)}:${p2(s)}.${String(us).padStart(6, "0")}${tz}`,
    );

  it("is idempotent and prints like datetime.isoformat()", () => {
    fc.assert(
      fc.property(iso, (s) => {
        const out = coerceDatetime(s) as string;
        expect(coerceDatetime(out)).toBe(out);
        expect(out).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?([+-]\d\d:\d\d)?$/);
        expect(out.endsWith(".000000")).toBe(false);
        if (/Z$/.test(s)) expect(out.endsWith("+00:00")).toBe(true);
      }),
    );
  });

  it("keeps Dates and unparsed text, and maps nullish to null", () => {
    fc.assert(
      fc.property(
        fc.date({ noInvalidDate: true }),
        fc.string().filter((s) => !/^\d{4}-/.test(s)),
        (d, s) => {
          expect(coerceDatetime(d)).toBe(d);
          expect(coerceDatetime(s)).toBe(s);
          expect(coerceDatetime(null)).toBeNull();
          expect(coerceDatetime(undefined)).toBeNull();
        },
      ),
    );
  });

  it("toDict prints a Date as aware UTC isoformat", () => {
    fc.assert(
      fc.property(fc.date({ min: new Date(0), max: new Date(4e12), noInvalidDate: true }), (d) => {
        const out = new MemoryMetadata({ createdAt: d }).toDict().created_at as string;
        expect(out.endsWith("+00:00")).toBe(true);
        expect(new Date(out).getTime()).toBe(d.getTime());
      }),
    );
  });
});

describe("BaseMemoryProvider", () => {
  it("await using closes the provider; supportsPreStoreFilter is opt-in", async () => {
    const close = vi.fn(async () => {});
    // Only close() matters here; the abstract methods are never called.
    const Provider = class extends (BaseMemoryProvider as unknown as new () => object) {
      close = close;
    } as unknown as new () => BaseMemoryProvider;
    {
      await using p = new Provider();
      expect(p.supportsPreStoreFilter).toBeUndefined();
    }
    expect(close).toHaveBeenCalledOnce();
  });
});
