// Port of continuum/llm/utils.py: model capability checks. Whether a provider can enforce an output
// schema is answered by the provider itself (`BaseProvider.supportsNativeSchema`, 03-WP4).

/** Providers that do NOT support tools and JSON mode simultaneously. */
const NO_TOOLS_WITH_JSON_PROVIDERS: ReadonlySet<string> = new Set([
  "gemini",
  "google",
  "vertex_ai",
]);

/** True if the model supports function calling (tools) together with JSON mode; Gemini does not. */
export function supportsToolsWithJsonMode(
  model: string,
  customLlmProvider?: string | null,
): boolean {
  if (customLlmProvider && NO_TOOLS_WITH_JSON_PROVIDERS.has(customLlmProvider.toLowerCase())) {
    return false;
  }
  const modelLower = model.toLowerCase();
  return !["gemini", "vertex"].some((p) => modelLower.includes(p));
}
