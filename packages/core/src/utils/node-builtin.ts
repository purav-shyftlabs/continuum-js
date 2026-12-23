// TS-only: a Node built-in module loaded when it is first needed, through
// `process.getBuiltinModule` (Node 22.3+, Bun, Deno). A module that names Node built-ins this way has
// no static `node:*` import, so a bundle for an edge runtime (Next.js with webpack) still builds;
// the call throws only if that code path actually runs there.

/** The built-in module `id` (e.g. `"node:fs"`); throws where the runtime has none. */
export function nodeBuiltin<T>(id: string): T {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const mod = proc?.getBuiltinModule?.(id);
  if (mod === undefined || mod === null) throw new Error(`${id} is not available in this runtime`);
  return mod as T;
}
