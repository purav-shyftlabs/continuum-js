// Adapters for fixtures/memory/intelligence (05-WP5): IntelligentMemoryClient's JSON recovery,
// prompts, importance parsing and the entity/profile writes, mirroring generate_memory_intelligence.py.
import { vi } from "vitest";
import {
  IntelligentMemoryClient,
  MemoryClient,
  type PreStoreFilter,
} from "../../../packages/memory/src/index.js";
import { internals } from "../../../packages/memory/src/intelligence.js";
import type { Adapter } from "./cases.js";

class FakeLlm {
  prompts: string[] = [];
  constructor(private readonly reply: string | null) {}
  async chat(messages: { content: string }[]) {
    this.prompts.push(messages[0]?.content as string);
    return { content: this.reply };
  }
}

const client = () => new IntelligentMemoryClient({ autoInitialize: false });
// JSON round trip: Python cannot tell -0 from 0, and the fixture holds JSON.
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

function makeFilter(spec: string | null): PreStoreFilter | null {
  if (spec === null) return null;
  if (spec === "raise") {
    return () => {
      throw new Error("filter down");
    };
  }
  return (facts) => facts.filter((f) => !f.includes(spec));
}

/** Runs one helper with MemoryClient.add recorded; the writes plus the escaping error, if any. */
async function runWrites(call: () => Promise<void>): Promise<unknown> {
  const writes: unknown[] = [];
  const add = vi
    .spyOn(MemoryClient.prototype, "add")
    .mockImplementation(async (messages, o = {}) => {
      const { stored_at: _, ...metadata } = (o.metadata ?? {}) as Record<string, unknown>;
      writes.push({
        messages,
        user_id: o.userId ?? null,
        metadata,
        infer: o.infer ?? true,
        filtered: o.preStoreFilter != null,
      });
      return undefined as never;
    });
  const sleep = vi.spyOn(internals, "sleep").mockResolvedValue();
  let raised: unknown = null;
  try {
    await call();
  } catch (e) {
    raised = { error: (e as Error).name, message: (e as Error).message };
  } finally {
    add.mockRestore();
    sleep.mockRestore();
  }
  return plain({ writes, raised });
}

export const intelligenceAdapters: Record<string, Adapter> = {
  "intelligence/extract-json": (i) => {
    try {
      return plain(IntelligentMemoryClient._extractJson(i.content));
    } catch (e) {
      throw Object.assign(e as Error, { pyName: (e as Error).name });
    }
  },
  "intelligence/prompts": async (i) => {
    const c = client();
    const llm = new FakeLlm("");
    if (i.kind === "importance") await c._scoreImportance(i.text, llm);
    else if (i.kind === "entities")
      await runWrites(() => c._extractAndStoreEntities(i.text, "u1", llm));
    else {
      vi.spyOn(c, "getUserProfile").mockResolvedValue(i.existing);
      await runWrites(() => c._updateUserProfile("u1", i.text, llm));
    }
    return llm.prompts[0];
  },
  "intelligence/importance": (i) => client()._scoreImportance("text", new FakeLlm(i.reply)),
  "intelligence/entities": (i) => {
    const c = client();
    return runWrites(() =>
      c._extractAndStoreEntities("text", "u1", new FakeLlm(i.reply), makeFilter(i.filter)),
    );
  },
  "intelligence/profile": (i) => {
    const c = client();
    vi.spyOn(c, "getUserProfile").mockResolvedValue(i.existing);
    return runWrites(() =>
      c._updateUserProfile("u1", "text", new FakeLlm(i.reply), makeFilter(i.filter)),
    );
  },
};
