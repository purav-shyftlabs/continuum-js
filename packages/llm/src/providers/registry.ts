// Port of continuum/llm/providers/__init__.py: the provider registry and router.
//
// Routing is an open registry: built-in providers register their model-name prefixes when their
// package's `register` module is imported (`@shyftlabs/continuum-llm-openai/register`,
// `@shyftlabs/continuum-llm-anthropic/register`), and third parties add their own backend the same way:
//
//   registerProvider("myco/", (config, settings) => new MyProvider(...));
//
// Resolution order in getProvider():
//   1. Smart Gateway short-circuit: if SMART_GATEWAY_URL is set, ALL models go through the gateway
//      provider (registry bypassed by design). The gateway class lives in @shyftlabs/continuum-llm-openai and
//      is reached through the slot set by registerGatewayFactory().
//   2. The longest registered prefix that matches the lowercased model name.
//   3. The default factory (OpenAI): gpt-*, azure/, openai/, ...
import {
  ConfigurationError,
  compareCodePoints,
  getLogger,
  pyRepr,
  type Settings,
  settings,
} from "@shyftlabs/continuum-core";
import type { LLMConfig } from "../config.js";
import type { ProviderLike } from "./base.js";

const log = getLogger("continuum.llm.providers");

/** Builds a ready provider from the per-call LLMConfig and the global Settings. */
export type ProviderFactory = (config: LLMConfig, settings: Settings) => ProviderLike;

/** Arguments the Smart Gateway provider is built with. */
export interface GatewayFactoryOptions {
  gatewayUrl: string;
  apiKey: string | null;
  routerMode: string;
  maxRetries: number | null;
}

/** Builds the Smart Gateway provider (set by `@shyftlabs/continuum-llm-openai/register`). */
export type GatewayFactory = (options: GatewayFactoryOptions) => ProviderLike;

/** Continuum mode to gateway tier (encoded in the model field, e.g. "auto/mid"). */
export const MODE_TO_TIER: Readonly<Record<string, string>> = {
  quality: "quality",
  modest: "mid",
  strict: "cheap",
};

/** `_MODE_TO_TIER.get(mode, "mid")`. */
export function tierForMode(mode: string | null | undefined): string {
  return mode != null && Object.hasOwn(MODE_TO_TIER, mode) ? (MODE_TO_TIER[mode] as string) : "mid";
}

const providers = new Map<string, ProviderFactory>();
let defaultFactory: ProviderFactory | null = null;
let gatewayFactory: GatewayFactory | null = null;
// Prefixes registered by the built-in register modules; anything else is a custom provider, which
// the gateway short-circuit warns (once) about shadowing.
const builtinPrefixes = new Set<string>();
let gatewayShadowWarned = false;

/**
 * Register a provider factory for model names starting with `prefix`.
 *
 * `prefix` is matched case-insensitively against the model name (e.g. `"claude/"`, `"gemini/"`, or
 * a bare vendor tag like `"claude-"`). Re-registering an existing prefix overrides it, so projects
 * can swap a built-in provider for their own implementation. The Smart Gateway, when configured,
 * takes precedence over every registration.
 */
export function registerProvider(prefix: string, factory: ProviderFactory): void {
  providers.set(prefix.toLowerCase(), factory);
}

/** Set the fallback factory used when no registered prefix matches. */
export function registerDefaultProvider(factory: ProviderFactory): void {
  defaultFactory = factory;
}

/** @internal Record `prefix` as a built-in registration (called by the built-in register modules). */
export function markBuiltinPrefix(prefix: string): void {
  builtinPrefixes.add(prefix.toLowerCase());
}

/** @internal Set the Smart Gateway provider factory (called by `@shyftlabs/continuum-llm-openai/register`). */
export function registerGatewayFactory(factory: GatewayFactory | null): void {
  gatewayFactory = factory;
}

function gatewayProvider(config: LLMConfig, gatewayUrl: string): ProviderLike {
  // The gateway short-circuit shadows every registration. Built-ins are expected to be shadowed
  // (that's the feature), but a CUSTOM provider going silently inert is a footgun: say so once.
  const custom = [...providers.keys()].filter((p) => !builtinPrefixes.has(p));
  if (custom.length > 0 && !gatewayShadowWarned) {
    gatewayShadowWarned = true;
    log.warning(
      "SMART_GATEWAY_URL is set: ALL models route through the Smart Gateway, so custom provider registrations %s are bypassed. Unset SMART_GATEWAY_URL (set it to '') to use them.",
      pyRepr(custom.sort(compareCodePoints)),
    );
  }
  const mode = config.gatewayRouterMode || settings.smartGatewayDefaultMode;
  const routedModel =
    config.model.includes("/") || config.model.startsWith("auto")
      ? config.model
      : `auto/${tierForMode(mode)}`;
  log.info("🔀 Smart Gateway routing: model=%s mode=%s url=%s", routedModel, mode, gatewayUrl);
  if (!gatewayFactory) {
    throw new ConfigurationError(
      "SMART_GATEWAY_URL is set but no gateway provider is registered; import '@shyftlabs/continuum-llm-openai/register'.",
      { configKey: "SMART_GATEWAY_URL" },
    );
  }
  return gatewayFactory({
    gatewayUrl,
    apiKey: settings.smartGatewayApiKey,
    routerMode: mode,
    maxRetries: config.maxRetries,
  });
}

/**
 * Return the appropriate provider for a given LLMConfig.
 *
 * Routing rules (checked in order):
 *   - SMART_GATEWAY_URL set: the gateway provider (all models route through the gateway)
 *   - the longest registered model-name prefix that matches: its provider
 *   - no match: the default provider (OpenAI: gpt-*, azure/, openai/, ...)
 */
export function getProvider(config: LLMConfig): ProviderLike {
  if (settings.smartGatewayUrl) return gatewayProvider(config, settings.smartGatewayUrl);

  const model = config.model.toLowerCase();
  // Longest matching prefix wins, so "claude-3-5/" beats "claude-" when both are present.
  let match: string | null = null;
  for (const p of providers.keys()) {
    if (model.startsWith(p) && (match === null || p.length > match.length)) match = p;
  }
  if (match !== null) return (providers.get(match) as ProviderFactory)(config, settings);
  if (defaultFactory) return defaultFactory(config, settings);
  // Python registers the OpenAI default at import; here it comes from @shyftlabs/continuum-llm-openai/register.
  throw new Error(`No provider registered for model '${config.model}' and no default set.`);
}

/** @internal Registry state for tests (Python tests reach into the module globals). */
export interface RegistryInternals {
  readonly providers: Map<string, ProviderFactory>;
  readonly builtinPrefixes: Set<string>;
  defaultFactory: ProviderFactory | null;
  gatewayShadowWarned: boolean;
  /** Snapshot every registry global; the returned function restores them. */
  snapshot(): () => void;
}

/** @internal */
export const __registryForTests: RegistryInternals = {
  providers,
  builtinPrefixes,
  get defaultFactory() {
    return defaultFactory;
  },
  set defaultFactory(f) {
    defaultFactory = f;
  },
  get gatewayShadowWarned() {
    return gatewayShadowWarned;
  },
  set gatewayShadowWarned(v) {
    gatewayShadowWarned = v;
  },
  snapshot() {
    const saved = new Map(providers);
    const savedBuiltins = new Set(builtinPrefixes);
    const savedDefault = defaultFactory;
    const savedGateway = gatewayFactory;
    const savedWarned = gatewayShadowWarned;
    return () => {
      providers.clear();
      for (const [k, v] of saved) providers.set(k, v);
      builtinPrefixes.clear();
      for (const p of savedBuiltins) builtinPrefixes.add(p);
      defaultFactory = savedDefault;
      gatewayFactory = savedGateway;
      gatewayShadowWarned = savedWarned;
    };
  },
};
