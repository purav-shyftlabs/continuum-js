// Ported from playground/gateway-local-shop/test_memory_list.py @ continuum 2.1.0 (fa2f7de)
// Provenance labels on /memory/list and the human-review endpoint (security finding F6), exercised
// through the Hono app over a stubbed memory client: response shape only, no servers, no agent.
import { Script } from "node:vm";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app, HTML_PAGE, state, type WebMemoryClient } from "../src/web.ts";

const PROVENANCE_KEY = "_data_labels";
const REVIEWED = "_reviewed";
const runs = { numRuns: 20 } as const;

type Entry = { id: string; memory: string; metadata?: unknown };
type Dict = Record<string, unknown>;

const text = fc.string({ minLength: 1, maxLength: 40 });
const memId = fc.stringMatching(/^id-[a-z0-9]{1,12}$/);
const labels = fc.array(fc.constantFrom("external", "pii", "untrusted"), {
  minLength: 1,
  maxLength: 3,
});
const reviewRecord = fc.record({
  by: fc.stringMatching(/^[a-z]{1,8}$/),
  at: fc.date({ noInvalidDate: true }).map((d) => d.toISOString().slice(0, 19)),
  cleared: labels,
});

const originalGetter = state.getMemoryClient;
afterEach(() => {
  state.getMemoryClient = originalGetter;
});

const entry = (id: string, memory: string, metadata?: unknown): Entry => ({ id, memory, metadata });

/** GET /memory/list over a stubbed memory client, returning the payload. */
async function listing(entries: Entry[]): Promise<Dict> {
  const client = { getAll: vi.fn(async () => entries), isEnabled: true };
  state.getMemoryClient = () => client as unknown as WebMemoryClient;
  const res = await app.request("/memory/list?user_id=u1");
  return (await res.json()) as Dict;
}

const first = (data: Dict): Dict => (data.memories as Dict[])[0] as Dict;

describe("TestListingSurfacesProvenance", () => {
  it("test_tainted_row_reports_its_labels", async () => {
    await fc.assert(
      fc.asyncProperty(memId, text, labels, async (id, t, l) => {
        const data = await listing([entry(id, t, { [PROVENANCE_KEY]: l })]);
        expect(data.success).toBe(true);
        expect(first(data).labels).toEqual(l);
      }),
      runs,
    );
  });

  it("test_clean_row_reports_no_labels", async () => {
    // null rather than [] -- a row written before provenance existed is genuinely unlabelled.
    await fc.assert(
      fc.asyncProperty(memId, text, async (id, t) => {
        expect(first(await listing([entry(id, t, null)])).labels).toBeNull();
      }),
      runs,
    );
  });

  it("test_existing_fields_are_unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(memId, text, async (id, t) => {
        const m = first(await listing([entry(id, t, null)]));
        expect(m.id).toBe(id);
        expect(m.text).toBe(t);
      }),
      runs,
    );
  });

  it("test_mixed_listing_distinguishes_the_rows", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, labels, async (a, b, l) => {
        const data = await listing([
          entry("id-clean", a, null),
          entry("id-dirty", b, { [PROVENANCE_KEY]: l }),
        ]);
        const byId = Object.fromEntries((data.memories as Dict[]).map((m) => [m.id, m.labels]));
        expect(byId).toEqual({ "id-clean": null, "id-dirty": l });
      }),
      runs,
    );
  });
});

describe("TestListingToleratesOddMetadata", () => {
  // Metadata round-trips through a vector store as JSON; a malformed stamp must not fail a cleanup.
  it("test_metadata_missing_entirely", async () => {
    expect(first(await listing([entry("id-4", "text", {})])).labels).toBeNull();
  });

  it("test_metadata_is_not_a_dict", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.string(), fc.integer(), fc.array(fc.string()), fc.boolean()),
        async (bad) => {
          const data = await listing([entry("id-5", "text", bad)]);
          expect(data.success).toBe(true);
          expect(first(data).labels).toBeNull();
        },
      ),
      runs,
    );
  });

  it("test_other_metadata_keys_are_not_leaked", async () => {
    // Only provenance is surfaced; the rest carries session and user ids.
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.stringMatching(/^[a-z_]{1,10}$/), fc.string()),
        labels,
        async (extra, l) => {
          const data = await listing([entry("id-6", "text", { ...extra, [PROVENANCE_KEY]: l })]);
          expect(first(data)).toEqual({ id: "id-6", text: "text", labels: l, reviewed: null });
        },
      ),
      runs,
    );
  });
});

describe("TestListingSurfacesReviewRecords", () => {
  it("test_reviewed_row_reports_its_record", async () => {
    await fc.assert(
      fc.asyncProperty(reviewRecord, async (record) => {
        const data = await listing([entry("id-1", "Jack is a student", { [REVIEWED]: record })]);
        expect(first(data).reviewed).toEqual(record);
      }),
      runs,
    );
  });

  it("test_unreviewed_row_reports_none", async () => {
    expect(first(await listing([entry("id-2", "name is Tom", null)])).reviewed).toBeNull();
  });

  it("test_a_reviewed_row_carries_no_labels", async () => {
    // Mutually exclusive by construction: markReviewed removes the label as it writes the record.
    await fc.assert(
      fc.asyncProperty(reviewRecord, async (record) => {
        const m = first(
          await listing([entry("id-3", "Jack is a student", { [REVIEWED]: record })]),
        );
        expect(m.labels).toBeNull();
        expect(m.reviewed).not.toBeNull();
      }),
      runs,
    );
  });
});

describe("TestApproveEndpoint", () => {
  async function approve({
    mark = vi.fn(async (_id: string, _opts: { reviewer: string }) => null),
    userId = "tom",
  } = {}) {
    const client = { markReviewed: mark, isEnabled: true };
    state.getMemoryClient = () => client as unknown as WebMemoryClient;
    const res = await app.request("/memory/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memory_id: "id-1", user_id: userId }),
    });
    return { data: (await res.json()) as Dict, client, status: res.status };
  }

  it("test_marks_the_row_reviewed", async () => {
    const { data, client } = await approve();
    expect(data.success).toBe(true);
    expect(client.markReviewed).toHaveBeenCalledOnce();
  });

  it("test_records_the_reviewer", async () => {
    // Attribution is the point of the record, so the caller's identity has to reach it.
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/), async (u) => {
        const { client } = await approve({ userId: u });
        expect(client.markReviewed.mock.calls[0]?.[1]).toEqual({ reviewer: u });
      }),
      runs,
    );
  });

  it("test_failure_is_reported_not_raised", async () => {
    // The panel shows `error`; a 500 would leave the reviewer unsure whether it was recorded.
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z ]{1,30}$/), async (reason) => {
        const failing = vi.fn(async () => {
          throw new Error(reason);
        });
        const { data, status } = await approve({ mark: failing as never });
        expect(status).toBe(200);
        expect(data.success).toBe(false);
        expect(data.error).toContain(reason);
      }),
      runs,
    );
  });

  it("test_no_memory_client_is_reported", async () => {
    state.getMemoryClient = () => null;
    const res = await app.request("/memory/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memory_id: "x", user_id: "tom" }),
    });
    expect(((await res.json()) as Dict).success).toBe(false);
  });
});

describe("TestPageScriptParses", () => {
  // One syntax error kills the whole script block, so every handler on the page silently vanishes.
  it("test_inline_script_is_valid_javascript", () => {
    const blocks = [...HTML_PAGE.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(blocks, "the page is expected to carry an inline script").not.toHaveLength(0);
    for (const [i, block] of blocks.entries()) {
      expect(() => new Script(block ?? ""), `script block ${i} does not parse`).not.toThrow();
    }
  });
});
