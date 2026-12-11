// Tool data-label resolution of continuum/agent/services/tool_service.py (resolve_tool_data_labels,
// _matching_registry_keys, ToolService._warn_on_unresolvable_data_labels). Logs as tool_service.
import { compareCodePoints, getLogger } from "@shyftlabs/continuum-core";
import { NAMESPACE_SEPARATOR } from "@shyftlabs/continuum-tools";
import type { BaseAgent } from "../base.js";

const logger = getLogger("continuum.agent.services.tool_service");

/** A tool registry: the ToolExecutor's Map, or a plain record keyed by tool name. */
type Registry = Map<string, unknown> | Record<string, unknown> | null | undefined;

/** `name.rsplit("__", 1)[-1]`: the raw tool name after the last namespace separator. */
function rawName(name: string): string {
  const i = name.lastIndexOf(NAMESPACE_SEPARATOR);
  return i < 0 ? name : name.slice(i + NAMESPACE_SEPARATOR.length);
}

/**
 * Labels declared for `calledName`, by namespaced or raw key.
 *
 * A server given a `name=` delivers every tool as `<server>__<tool>`, so matching only the exact
 * string let a raw declaration miss and every protection keyed on that taint silently stop
 * applying. The raw name is what a user knows; the namespaced name is needed when two servers
 * expose the same tool name, and so wins when both are declared. Only a whole trailing segment
 * counts: `lookup_patient` must not match `clinic__bulk_lookup_patient`.
 */
export function resolveToolDataLabels(
  toolDataLabels: Record<string, Iterable<string> | null | undefined> | null | undefined,
  calledName: string,
): Set<string> {
  if (!toolDataLabels || Object.keys(toolDataLabels).length === 0) return new Set();
  const get = (k: string) => (Object.hasOwn(toolDataLabels, k) ? toolDataLabels[k] : undefined);
  const exact = new Set(get(calledName) ?? []);
  if (exact.size > 0) return exact;
  if (calledName.includes(NAMESPACE_SEPARATOR)) return new Set(get(rawName(calledName)) ?? []);
  return new Set();
}

/** Registry entries a declared label name applies to (sorted). */
export function matchingRegistryKeys(registry: Registry, declared: string): string[] {
  if (!registry) return [];
  const keys = registry instanceof Map ? [...registry.keys()] : Object.keys(registry);
  return keys.filter((k) => k === declared || rawName(k) === declared).sort(compareCodePoints);
}

// Python sets `agent._warned_unresolvable_data_labels`; a WeakSet keeps user objects untouched.
let warned = new WeakSet<object>();

/** @internal Forget which agents were warned (tests only). */
export function __resetToolServiceWarningsForTests(): void {
  warned = new WeakSet();
}

/**
 * Report `toolDataLabels` entries that name no tool, or several. A declaration matching nothing
 * protects nothing and says nothing; one matching several servers taints all of them (fails
 * closed) but is reported so the user can disambiguate. Once per agent.
 */
export function warnOnUnresolvableDataLabels(agent: BaseAgent): void {
  if (warned.has(agent)) return;
  const registry = (agent.toolExecutor as { toolRegistry?: Registry } | null)?.toolRegistry;
  const known = registry instanceof Map ? [...registry.keys()] : Object.keys(registry ?? {});
  if (known.length === 0) return; // nothing to compare against yet
  warned.add(agent);

  const unmatched: string[] = [];
  const ambiguous: [string, string[]][] = [];
  for (const declared of Object.keys(agent.config.toolDataLabels)) {
    const matches = matchingRegistryKeys(registry, declared);
    if (matches.length === 0) unmatched.push(declared);
    else if (matches.length > 1) ambiguous.push([declared, matches]);
  }
  if (unmatched.length > 0) {
    logger.warning(
      "Agent '%s' declares data labels for %s, which match no tool on any connected server, so those labels are never applied and anything gated on them silently stops applying. Known tools: %s",
      agent.name,
      unmatched.sort(compareCodePoints),
      known.sort(compareCodePoints),
    );
  }
  for (const [declared, matches] of ambiguous.sort((a, b) => compareCodePoints(a[0], b[0]))) {
    logger.warning(
      "Agent '%s' declares data labels for '%s', which matches %s on more than one server -- all of them are labelled. Use the namespaced name to label only the one you mean.",
      agent.name,
      declared,
      matches,
    );
  }
}
