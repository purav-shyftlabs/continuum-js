// The tokenizer `countTokens` uses: registered by `@shyftlabs/continuum-llm/tokenizer` (js-tiktoken).
/** A tiktoken-style encoder. */
export interface TokenEncoder {
  encode(text: string): ArrayLike<number>;
}

/** `tiktoken.encoding_for_model(model)`, falling back to `cl100k_base` for unknown models. */
export type EncoderForModel = (model: string) => TokenEncoder;

/** Makes the tokenizer's tables for a model ready, where they load asynchronously. Never rejects. */
export type TokenizerPreload = (model: string) => Promise<void>;

let encoderForModel: EncoderForModel | null = null;
let preloadEncoder: TokenizerPreload | null = null;

/**
 * Set the tokenizer used by `countTokens` (`@shyftlabs/continuum-llm/tokenizer` registers js-tiktoken),
 * and optionally how to make its tables ready ({@link prepareTokenizer}).
 */
export function setTokenizer(
  fn: EncoderForModel | null,
  preload: TokenizerPreload | null = null,
): void {
  encoderForModel = fn;
  preloadEncoder = preload;
}

/**
 * Make the registered tokenizer ready to count for `model`. Its tables load synchronously on Node,
 * Bun and Deno; in a bundled app or a traced deploy they are imported instead, and a count taken
 * before that import settles is the chars // 4 estimate. Async callers await this before counting.
 */
export async function prepareTokenizer(model: string): Promise<void> {
  await preloadEncoder?.(model.split("/").at(-1) as string);
}

/** @internal The encoder registered with {@link setTokenizer}, if any. */
export function registeredEncoder(): EncoderForModel | null {
  return encoderForModel;
}
