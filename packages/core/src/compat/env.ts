// `os.environ.get` across runtimes: an injected record wins, then Deno.env, then process.env.

let injected: Readonly<Record<string, string | undefined>> | undefined;

/** Inject the environment explicitly (edge and browser runtimes have no process env). */
export function configureEnv(vars: Readonly<Record<string, string | undefined>> | undefined): void {
  injected = vars;
}

interface EnvGlobals {
  Deno?: { env?: { get(name: string): string | undefined; toObject(): Record<string, string> } };
  process?: { env?: Record<string, string | undefined> };
}

/** `os.environ.get(name)`: the variable's value, or `undefined` when unset. */
export function env(name: string): string | undefined {
  if (injected) return injected[name];
  const g = globalThis as EnvGlobals;
  try {
    if (g.Deno?.env) return g.Deno.env.get(name);
  } catch {
    return undefined; // Deno without --allow-env throws
  }
  return g.process?.env?.[name];
}

/** The whole environment (`os.environ`), or `undefined` when the runtime cannot list it. */
export function envRecord(): Readonly<Record<string, string | undefined>> | undefined {
  if (injected) return injected;
  const g = globalThis as EnvGlobals;
  try {
    if (g.Deno?.env) return g.Deno.env.toObject();
  } catch {
    return undefined;
  }
  return g.process?.env;
}
