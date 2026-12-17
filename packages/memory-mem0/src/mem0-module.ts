// The optional `mem0ai` peer, as Python's `try: from mem0 import Memory`: the package imports (and
// reports MEM0_AVAILABLE = false) when mem0ai is not installed. TS difference: importing this module
// only resolves mem0ai; loading it (about 250 ms, with its native better-sqlite3) waits for the first
// Mem0Provider, so `import "shyftlabs-continuum-ts"` stays fast when memory is off or not used yet.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The mem0ai/oss `Memory` calls the provider makes (mem0ai 3.3.1 shapes, spike §e). */
export interface Mem0Memory {
  add(messages: unknown, options: Record<string, unknown>): Promise<unknown>;
  search(query: string, options: Record<string, unknown>): Promise<unknown>;
  get(memoryId: string): Promise<unknown>;
  getAll(options: Record<string, unknown>): Promise<unknown>;
  delete(memoryId: string): Promise<unknown>;
  deleteAll(options: Record<string, unknown>): Promise<unknown>;
  update(memoryId: string, options: Record<string, unknown>): Promise<unknown>;
  history(memoryId: string): Promise<unknown>;
  reset(): Promise<unknown>;
}

/** A mem0 `Memory` class: built from a mem0ai/oss (camelCase) config. */
export type Mem0MemoryClass = new (config: Record<string, unknown>) => Mem0Memory;

let loaded: Mem0MemoryClass | null | undefined;

/**
 * mem0ai/oss's `Memory`, loaded on the first call, or null when mem0ai (or a native peer it imports)
 * cannot load.
 */
export function loadMem0Memory(): Mem0MemoryClass | null {
  if (loaded === undefined) {
    try {
      loaded = (require("mem0ai/oss") as { Memory?: Mem0MemoryClass }).Memory ?? null;
    } catch {
      loaded = null;
    }
  }
  return loaded;
}

function installed(): boolean {
  try {
    require.resolve("mem0ai/oss");
    return true;
  } catch {
    return false;
  }
}

/** Whether mem0ai/oss is installed (Python `MEM0_AVAILABLE`); it is loaded by the first provider. */
export const MEM0_AVAILABLE: boolean = installed();
