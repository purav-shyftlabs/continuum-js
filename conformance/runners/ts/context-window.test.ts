// context-window conformance: the cases in fixtures/context-window against @shyftlabs/continuum-llm's
// ContextWindowManager, with the js-tiktoken tokenizer registered (counts equal Python tiktoken).
import { ContextWindowManager, type TruncationStrategy } from "@shyftlabs/continuum-llm";
import "../../../packages/llm/src/tokenizer.ts";
import { defineArea } from "./cases.js";

/** Expose the Python class name, so the runner also compares the exact error message. */
function pyErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw Object.assign(e as Error, { pyName: (e as Error).name });
  }
}

defineArea("context-window", {
  "count-tokens": (i) => new ContextWindowManager().countTokens(i.messages, i.model),
  "model-limits": (i) =>
    new ContextWindowManager({ defaultBufferPercent: i.default_buffer_percent })
      .getModelLimits(i.model, i.buffer)
      .toDict(),
  truncate: (i) =>
    pyErrors(() => {
      const [messages, result] = new ContextWindowManager().truncateMessages(
        i.messages,
        i.model,
        i.strategy as TruncationStrategy | null,
        i.buffer,
      );
      return { messages, result: result.toDict() };
    }),
});
