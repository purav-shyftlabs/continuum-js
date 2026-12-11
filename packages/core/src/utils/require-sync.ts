// TS-only: synchronous loading of an optional CommonJS peer (ioredis, langfuse) at the moment it is
// first needed, instead of a dynamic import started when the module loads (which costs every
// process the peer's load time, needed or not). Platform-neutral: it uses
// `process.getBuiltinModule("node:module")` (Node 22.3+, Bun, Deno) when present, and otherwise
// tells the caller to fall back to its asynchronous import.

/** Result of {@link requireSync}: the module, `null` when it cannot be loaded, `undefined` when this
 * runtime cannot load synchronously (use the asynchronous import). */
export type RequireSyncResult<T> = T | null | undefined;

type CreateRequire = (from: string) => (id: string) => unknown;

function nodeCreateRequire(): CreateRequire | null {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule !== "function") return null;
  try {
    const mod = proc.getBuiltinModule("node:module") as
      | { createRequire?: CreateRequire }
      | undefined;
    return typeof mod?.createRequire === "function" ? mod.createRequire : null;
  } catch {
    return null;
  }
}

/** Whether {@link requireSync} can load modules on this runtime. */
export function canRequireSync(parentUrl: string | undefined): boolean {
  return Boolean(parentUrl) && nodeCreateRequire() !== null;
}

/**
 * Load `specifier` synchronously, resolved from `parentUrl` (the caller's `import.meta.url`): the
 * module's exports, `null` if it is not installed or throws while loading, `undefined` if this
 * runtime has no synchronous loader.
 */
export function requireSync<T>(
  specifier: string,
  parentUrl: string | undefined,
): RequireSyncResult<T> {
  const createRequire = nodeCreateRequire();
  if (!createRequire || !parentUrl) return undefined;
  try {
    return createRequire(parentUrl)(specifier) as T;
  } catch {
    return null;
  }
}
