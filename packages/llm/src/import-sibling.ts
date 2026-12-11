// One module instance per process for the sibling @shyftlabs/continuum-* packages loaded on demand.
// In the CommonJS build (__CONTINUUM_CJS__, set by the tsup preset) they load with `require`, as the
// rest of a CJS process loads them; `import()` there would load their ESM build, a second copy with
// its own module state (registries, context variables), which the rest of the process never sees.
declare const __CONTINUUM_CJS__: boolean;
declare const require: (id: string) => unknown;

/** Load the sibling package `name`: `require` in the CommonJS build, `import()` in the ESM build. */
export function importSibling<T>(name: string): Promise<T> {
  if (typeof __CONTINUUM_CJS__ !== "undefined" && __CONTINUUM_CJS__) {
    return new Promise<T>((resolve) => resolve(require(name) as T));
  }
  return import(/* @vite-ignore */ name) as Promise<T>;
}
