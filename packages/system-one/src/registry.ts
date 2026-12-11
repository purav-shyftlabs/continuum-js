// Port of continuum/system_one/registry.py: choosing a System One backend by spec prefix, from the
// container, or from settings. A spec is `<prefix>:<model>` (`jev:jev-latest`, `local:<hf-id>`).
// There is deliberately no `llm:` prefix: with a seam's switch off, that seam already uses the LLM.
// Python's entry points become loadSystemOnePlugins() (async); creation stays synchronous because
// the container builds its classifier lazily from a sync getter.
import { locateContainer, pyRepr, settings } from "@shyftlabs/continuum-core";
import { JevClassifier, JevOpenRouterClassifier } from "./backends/jev.js";
import { LocalNLIClassifier } from "./backends/local-nli.js";
import { SystemOneNotConfiguredError } from "./exceptions.js";
import type { SystemOneClassifier } from "./types.js";

export const ENTRY_POINT_GROUP = "continuum.system_one";

/** Called with the model part of the spec. */
export type BackendFactory = (model: string) => SystemOneClassifier;

const factories = new Map<string, BackendFactory>();
const instances = new Map<string, SystemOneClassifier>();
// Python re-reads entry points on every lookup, so plugins survive clearClassifierCache().
const plugins = new Map<string, BackendFactory>();

// Laya stand-in (07-WP3 Laya part, out of scope by owner decision): becomes `(model) => new Cls({ model })`.
const notPorted =
  (prefix: string, wp: string): BackendFactory =>
  () => {
    throw new SystemOneNotConfiguredError(
      `The '${prefix}' System One backend is not ported yet (${wp}).`,
      { configKey: "system_one_backend" },
    );
  };

const BUILTIN: ReadonlyMap<string, BackendFactory> = new Map([
  ["jev", (model) => new JevClassifier({ model })],
  ["local", (model) => new LocalNLIClassifier({ model })],
  ["openrouter", (model) => new JevOpenRouterClassifier({ model })],
  ["laya", notPorted("laya", "out of scope by owner decision, 2026-12-10")],
  ["laya-mlx", notPorted("laya-mlx", "out of scope by owner decision, 2026-12-10")],
]);

/**
 * Register `factory` for specs starting `<prefix>:`. Replaces any earlier registration and drops
 * cached instances built by the old one.
 */
export function registerBackend(prefix: string, factory: BackendFactory): void {
  factories.set(prefix, factory);
  for (const spec of [...instances.keys()]) {
    if (spec.split(":", 1)[0] === prefix) instances.delete(spec);
  }
}

/** Forget cached instances and runtime registrations (for tests). */
export function clearClassifierCache(): void {
  instances.clear();
  factories.clear();
}

/** Python `str.partition(":")`, both parts whitespace-trimmed. */
function parse(spec: string): [string, string] {
  const i = spec.indexOf(":");
  const prefix = i < 0 ? "" : spec.slice(0, i).trim();
  const model = i < 0 ? "" : spec.slice(i + 1).trim();
  if (!prefix || !model) {
    throw new SystemOneNotConfiguredError(
      `System One backend spec ${pyRepr(spec)} must look like '<backend>:<model>', ` +
        "e.g. 'jev:jev-latest' or 'local:cross-encoder/nli-deberta-v3-small'.",
      { configKey: "system_one_backend" },
    );
  }
  return [prefix, model];
}

function factoryFor(prefix: string): BackendFactory {
  const registered = factories.get(prefix) ?? BUILTIN.get(prefix);
  if (registered) return registered;
  const plugin = plugins.get(prefix);
  if (plugin) {
    factories.set(prefix, plugin);
    return plugin;
  }
  const hint =
    prefix === "llm"
      ? " A general-purpose LLM is not a System One backend; leave the seam's switch off to use the LLM."
      : "";
  throw new SystemOneNotConfiguredError(
    `Unknown System One backend '${prefix}'. Built in: ${pyRepr([...BUILTIN.keys()].sort())}; ` +
      `others register through the '${ENTRY_POINT_GROUP}' entry-point group.${hint}`,
    { configKey: "system_one_backend" },
  );
}

/** Build a new backend instance for `spec` (uncached). */
export function createClassifier(spec: string): SystemOneClassifier {
  const [prefix, model] = parse(spec);
  return factoryFor(prefix)(model);
}

function cached(spec: string): SystemOneClassifier {
  let instance = instances.get(spec);
  if (!instance) {
    instance = createClassifier(spec);
    instances.set(spec, instance);
  }
  return instance;
}

/** The part of the container (06, @shyftlabs/continuum-runtime) this module reads. */
interface SystemOneContainer {
  readonly systemOneClassifier: SystemOneClassifier | null;
  // Optional: core's IContainer does not declare it yet (06).
  hasSystemOneClassifier?(): boolean;
}

function container(): SystemOneContainer | null {
  try {
    return locateContainer() as unknown as SystemOneContainer;
  } catch {
    // No runtime loaded: behave as an empty container, which builds from SYSTEM_ONE_BACKEND.
    return null;
  }
}

/**
 * The backend a seam should use. `spec` (a seam's own override) wins; then the container's
 * backend; then `SYSTEM_ONE_BACKEND`. Instances are cached per spec: a local model is expensive to
 * load, and building one per call would be a model load per request.
 */
export function resolveClassifier(spec?: string | null): SystemOneClassifier {
  if (spec) return cached(spec);
  const c = container();
  const backend = c
    ? c.systemOneClassifier
    : settings.systemOneBackend
      ? cached(settings.systemOneBackend)
      : null;
  if (backend) return backend;
  throw new SystemOneNotConfiguredError(
    "No System One backend is configured. Set SYSTEM_ONE_BACKEND (e.g. " +
      "'jev:jev-latest'), call container.set_system_one_classifier(...), or give " +
      "the seam its own backend spec.",
    { configKey: "system_one_backend" },
  );
}

/**
 * Fail at construction when `seam` opted in with no backend to answer it. Builds nothing, so
 * constructing an agent stays fast and offline.
 */
export function requireBackend(spec: string | null | undefined, options: { seam: string }): void {
  if (spec) {
    parse(spec);
    return;
  }
  if (settings.systemOneBackend) return;
  const c = container();
  if (c && (c.hasSystemOneClassifier?.() ?? c.systemOneClassifier != null)) return;
  throw new SystemOneNotConfiguredError(
    `${options.seam} is set to use the System One classifier, but no backend is ` +
      "configured. Set SYSTEM_ONE_BACKEND (e.g. 'jev:jev-latest'), call " +
      "container.set_system_one_classifier(...) before building the agent, or " +
      "give the seam its own backend spec.",
    { configKey: "system_one_backend" },
  );
}

/**
 * Load third-party backends (the TS form of the `continuum.system_one` entry-point group) from
 * `CONTINUUM_SYSTEM_ONE_PLUGINS="prefix=specifier#export,..."` and from each direct dependency's
 * `package.json` `"continuum": {"systemOne": {"<prefix>": "<specifier>#<export>"}}`. Specifiers
 * resolve from the working directory. Node, Bun and Deno only; elsewhere it loads nothing.
 */
export async function loadSystemOnePlugins(cwd?: string): Promise<void> {
  let node: Awaited<ReturnType<typeof nodeApis>>;
  try {
    node = await nodeApis();
  } catch {
    return;
  }
  const root = cwd ?? process.cwd();
  const entries: [string, string][] = [];
  for (const item of (process.env.CONTINUUM_SYSTEM_ONE_PLUGINS ?? "").split(",")) {
    const eq = item.indexOf("=");
    if (eq > 0) entries.push([item.slice(0, eq).trim(), item.slice(eq + 1).trim()]);
  }
  const deps = await readJson(node, node.path.join(root, "package.json"));
  for (const dep of Object.keys({ ...deps?.dependencies, ...deps?.devDependencies })) {
    const meta = await readJson(node, node.path.join(root, "node_modules", dep, "package.json"));
    for (const [prefix, target] of Object.entries(meta?.continuum?.systemOne ?? {})) {
      entries.push([prefix, target]);
    }
  }
  const req = node.module.createRequire(node.path.join(root, "package.json"));
  for (const [prefix, target] of entries) {
    const [specifier = "", name = "default"] = target.split("#");
    const file = specifier.startsWith(".")
      ? node.path.resolve(root, specifier)
      : req.resolve(specifier);
    const mod = (await import(node.url.pathToFileURL(file).href)) as Record<string, unknown>;
    if (typeof mod[name] !== "function") {
      throw new SystemOneNotConfiguredError(
        `System One plugin '${prefix}' (${target}) does not export a factory function.`,
        { configKey: "system_one_backend" },
      );
    }
    plugins.set(prefix, mod[name] as BackendFactory);
  }
}

// A variable specifier: bundlers leave it alone (and keep `node:`), so edge builds stay clean.
const load = <T>(specifier: string): Promise<T> => import(specifier) as Promise<T>;

async function nodeApis() {
  const [fs, path, module, url] = await Promise.all([
    load<typeof import("node:fs/promises")>("node:fs/promises"),
    load<typeof import("node:path")>("node:path"),
    load<typeof import("node:module")>("node:module"),
    load<typeof import("node:url")>("node:url"),
  ]);
  return { fs, path, module, url };
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  continuum?: { systemOne?: Record<string, string> };
}

async function readJson(
  node: Awaited<ReturnType<typeof nodeApis>>,
  file: string,
): Promise<PackageJson | null> {
  try {
    return JSON.parse(await node.fs.readFile(file, "utf8")) as PackageJson;
  } catch {
    return null;
  }
}
