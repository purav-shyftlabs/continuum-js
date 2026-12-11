// Ported from tests/unit/memory/test_filtered_memory.py @ continuum 2.1.0 (fa2f7de)
// pre_store_filter as a gate before the write, not a delete after it. The gate is driven against a
// stub base (mem0's Memory needs a live config); the real-class checks skip without mem0ai.
// TestTheGateCannotBeBypassedByConstruction::test_the_delete_fallback_is_still_wired scans the
// SessionClient and ports with 05-WP7. Facts and filters are generated.
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertMem0SeamIntact,
  buildFilteredMemoryClass,
  filteredMemory,
  loadMem0Memory,
  Mem0SeamError,
  type PreStoreFilter,
  usePreStoreFilter,
} from "../../src/index.js";

const Memory = loadMem0Memory();

const runs = { numRuns: 25 };
const fact = fc.string({ minLength: 1, maxLength: 30 });
const facts = fc.uniqueArray(fact, { minLength: 1, maxLength: 6 });
// Identifiers that are never `data` or a reserved word.
const ident = fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,6}$/).map((s) => `p_${s}`);

interface Writes {
  createMemory(data: string, existingEmbeddings: unknown, metadata?: unknown): Promise<unknown>;
  updateMemory(
    memoryId: unknown,
    data: string,
    existingEmbeddings: unknown,
    metadata?: unknown,
  ): Promise<unknown>;
}

/** A gated memory whose base records writes instead of making them (Python `_memory`). */
function makeMemory() {
  const written: string[] = [];
  class Base {
    async createMemory(data: string, _existingEmbeddings: unknown, _metadata?: unknown) {
      written.push(data);
      return "new-id";
    }
    async updateMemory(
      memoryId: unknown,
      data: string,
      _existingEmbeddings: unknown,
      _metadata?: unknown,
    ) {
      written.push(data);
      return memoryId;
    }
  }
  const subject = new (filteredMemory(Base))() as Writes;
  const useFilter = <R>(fn: PreStoreFilter | null, body: (suppressed: string[]) => Promise<R>) =>
    usePreStoreFilter(subject, fn, body);
  return { subject, written, useFilter };
}

/** A class with the given methods, each taking the given parameter names. */
function classWith(methods: Record<string, string[]>): new () => object {
  class Stub {}
  for (const [name, params] of Object.entries(methods)) {
    (Stub.prototype as unknown as Record<string, unknown>)[name] = new Function(
      ...params,
      "return null",
    );
  }
  return Stub;
}

describe("TestTheMem0SeamIsStillThere", () => {
  it.skipIf(!Memory)("test_the_seam_is_intact_against_the_installed_mem0", () => {
    // must not raise on the pinned version
    expect(() => assertMem0SeamIntact(Memory as NonNullable<typeof Memory>)).not.toThrow();
  });

  it("test_a_renamed_method_is_reported_loudly", () => {
    // Silently reverting to no filtering is the failure nobody notices.
    fc.assert(
      fc.property(ident, (renamed) => {
        const Renamed = classWith({
          [renamed]: ["data", "existingEmbeddings"],
          updateMemory: ["memoryId", "data", "existingEmbeddings", "metadata"],
        });
        expect(() => assertMem0SeamIntact(Renamed)).toThrow(Mem0SeamError);
        expect(() => assertMem0SeamIntact(Renamed)).toThrow(/createMemory/);
      }),
      runs,
    );
  });

  it("test_a_changed_signature_is_reported_loudly", () => {
    fc.assert(
      fc.property(fc.uniqueArray(ident, { minLength: 0, maxLength: 4 }), (params) => {
        const Changed = classWith({
          createMemory: params, // `data` renamed away
          updateMemory: ["memoryId", "data", "existingEmbeddings", "metadata"],
        });
        expect(() => assertMem0SeamIntact(Changed)).toThrow(Mem0SeamError);
        expect(() => assertMem0SeamIntact(Changed)).toThrow(/data/);
      }),
      runs,
    );
  });
});

describe("TestTheGate", () => {
  it("test_an_allowed_fact_is_written", async () => {
    await fc.assert(
      fc.asyncProperty(fact, async (f) => {
        const { subject, written, useFilter } = makeMemory();
        const suppressed = await useFilter(
          (fs) => fs,
          async (sup) => {
            expect(await subject.createMemory(f, {})).toBe("new-id");
            return sup;
          },
        );
        expect(written).toEqual([f]);
        expect(suppressed).toEqual([]);
      }),
      runs,
    );
  });

  it("test_a_rejected_fact_is_never_written", async () => {
    await fc.assert(
      fc.asyncProperty(fact, fact, async (needle, rest) => {
        const f = `${rest}${needle}`;
        const { subject, written, useFilter } = makeMemory();
        const [result, suppressed] = await useFilter(
          (fs) => fs.filter((x) => !x.includes(needle)),
          async (sup) => [await subject.createMemory(f, {}), sup] as const,
        );
        expect(written, "the row must never reach the store").toEqual([]);
        expect(result).toBeNull();
        expect(suppressed).toEqual([f]);
      }),
      runs,
    );
  });

  it("test_a_raising_filter_rejects_the_fact", async () => {
    // Fail closed: a filter that cannot answer has said nothing about it.
    await fc.assert(
      fc.asyncProperty(fact, fc.boolean(), async (f, async_) => {
        const { subject, written, useFilter } = makeMemory();
        const broken: PreStoreFilter = async_
          ? async () => Promise.reject(new Error("PII scanner unavailable"))
          : () => {
              throw new Error("PII scanner unavailable");
            };
        const suppressed = await useFilter(broken, async (sup) => {
          expect(await subject.createMemory(f, {})).toBeNull();
          return sup;
        });
        expect(written).toEqual([]);
        expect(suppressed).toEqual([f]);
      }),
      runs,
    );
  });

  it("test_no_filter_means_no_gate", async () => {
    // The shipped default: no detector, no guesses, nothing examined.
    await fc.assert(
      fc.asyncProperty(fact, async (f) => {
        const { subject, written } = makeMemory();
        expect(await subject.createMemory(f, {})).toBe("new-id");
        expect(written).toEqual([f]);
      }),
      runs,
    );
  });

  it("test_updates_are_gated_too", async () => {
    // Otherwise a rejected fact arrives by overwriting an existing row.
    await fc.assert(
      fc.asyncProperty(fact, fact, fact, async (needle, rest, rowId) => {
        const f = `${needle}${rest}`;
        const { subject, written, useFilter } = makeMemory();
        const suppressed = await useFilter(
          (fs) => fs.filter((x) => !x.includes(needle)),
          async (sup) => {
            expect(await subject.updateMemory(rowId, f, {})).toBeNull();
            return sup;
          },
        );
        expect(written).toEqual([]);
        expect(suppressed).toEqual([f]);
      }),
      runs,
    );
  });

  it("test_the_public_filter_signature_is_unchanged", async () => {
    // The gate offers one fact at a time; a filter written as string[] -> string[] must not notice.
    await fc.assert(
      fc.asyncProperty(facts, async (fs) => {
        const seen: string[][] = [];
        const recording: PreStoreFilter = (batch) => {
          seen.push(batch);
          return batch;
        };
        const { subject, useFilter } = makeMemory();
        await useFilter(recording, async () => {
          for (const f of fs) await subject.createMemory(f, {});
        });
        expect(seen).toEqual(fs.map((f) => [f]));
      }),
      runs,
    );
  });

  it("test_the_filter_does_not_leak_past_its_scope", async () => {
    // A long-lived Memory serves every write; a filter set for one must not gate the next.
    await fc.assert(
      fc.asyncProperty(fact, fact, async (rejected, later) => {
        const { subject, written, useFilter } = makeMemory();
        await useFilter(
          () => [],
          async () => subject.createMemory(rejected, {}),
        );
        await subject.createMemory(later, {});
        expect(written).toEqual([later]);
      }),
      runs,
    );
  });

  it("test_concurrent_writes_do_not_share_a_filter", async () => {
    // Interleaved writes on one Memory: each scope sees only its own filter (async context).
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 8 }), async (rejects) => {
        const { subject, written, useFilter } = makeMemory();
        let release!: () => void;
        const barrier = new Promise<void>((r) => {
          release = r;
        });
        const writes = rejects.map((reject, i) =>
          useFilter(reject ? () => [] : (fs) => fs, async () => {
            await barrier; // every scope is open before any write runs
            await subject.createMemory(`${reject ? "blocked" : "allowed"}-${i}`, {});
          }),
        );
        release();
        await Promise.all(writes);
        const allowed = rejects.flatMap((r, i) => (r ? [] : [`allowed-${i}`]));
        expect(written.toSorted(), "a rejecting filter leaked onto another write").toEqual(
          allowed.toSorted(),
        );
      }),
      runs,
    );
  });
});

describe("TestSuppressionIsReported", () => {
  it("test_suppressed_texts_are_collected_for_the_caller", async () => {
    // on_stored must not name a fact that was never written.
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.tuple(fact, fc.boolean()), { selector: ([f]) => f }),
        async (items) => {
          const { subject, useFilter } = makeMemory();
          const rejected = new Set(items.filter(([, r]) => r).map(([f]) => f));
          const suppressed = await useFilter(
            (fs) => fs.filter((f) => !rejected.has(f)),
            async (sup) => {
              for (const [f] of items) await subject.createMemory(f, {});
              return sup;
            },
          );
          expect(suppressed).toEqual(items.filter(([, r]) => r).map(([f]) => f));
        },
      ),
      runs,
    );
  });

  it("test_a_filter_returning_a_rewritten_string_does_not_count_as_allowed", async () => {
    // Only membership decides: a filter is a gate, not a transformer.
    await fc.assert(
      fc.asyncProperty(fact, fc.string({ minLength: 1, maxLength: 5 }), async (f, suffix) => {
        const { subject, written, useFilter } = makeMemory();
        const suppressed = await useFilter(
          (fs) => fs.map((x) => `${x}${suffix}`),
          async (sup) => {
            await subject.createMemory(f, {});
            return sup;
          },
        );
        expect(written).toEqual([]);
        expect(suppressed).toEqual([f]);
      }),
      runs,
    );
  });
});

describe("TestTheClassHandedToMem0", () => {
  it.skipIf(!Memory)("test_it_is_a_real_mem0_memory_with_the_gate_in_front", () => {
    const Mem0 = Memory as NonNullable<typeof Memory>;
    const cls = buildFilteredMemoryClass(Mem0);
    expect(cls.prototype, "mem0 must still see one of its own").toBeInstanceOf(Mem0);
    // The gate comes first in the prototype chain, or the row is written before anything is asked.
    const own = cls.prototype as unknown as Record<string, unknown>;
    const base = Mem0.prototype as unknown as Record<string, unknown>;
    for (const name of ["createMemory", "updateMemory"]) {
      expect(Object.hasOwn(own, name)).toBe(true);
      expect(own[name]).not.toBe(base[name]);
    }
  });

  // In TS the class is built with `new` (real-mem0.test.ts pins that mem0-TS's fromConfig drops a
  // subclass); this checks that construction keeps the gated class.
  it("test_from_config_constructs_the_gated_class", () => {
    const Base = classWith({
      createMemory: ["data", "existingEmbeddings", "metadata"],
      updateMemory: ["memoryId", "data", "existingEmbeddings", "metadata"],
    });
    const cls = buildFilteredMemoryClass(Base);
    expect(new cls()).toBeInstanceOf(cls);
  });

  it("test_the_seam_is_checked_when_the_class_is_built", () => {
    // The check runs on the path that builds the class, not only when a test calls it.
    fc.assert(
      fc.property(ident, (renamed) => {
        const Broken = classWith({ [renamed]: ["data"], updateMemory: ["memoryId", "data"] });
        expect(() => buildFilteredMemoryClass(Broken)).toThrow(Mem0SeamError);
      }),
      runs,
    );
  });
});

describe("TestTheGateCannotBeBypassedByConstruction", () => {
  it("test_the_provider_uses_the_synchronous_memory", () => {
    // Python guards against AsyncMemory. mem0-TS has one Memory, but `Memory.fromConfig()` returns
    // a plain Memory (no gate), so the provider must build the gated class and construct it with new.
    const src = readFileSync(new URL("../../src/mem0-provider.ts", import.meta.url), "utf8");
    const code = src.replace(/\/\/.*$/gm, "");
    expect(code, "the provider no longer builds the gated class").toContain(
      "buildFilteredMemoryClass(",
    );
    expect(code).toMatch(/new GatedMemory\(/);
    expect(code, "fromConfig() drops the gate").not.toMatch(/\bfromConfig\s*\(/);
  });
});
