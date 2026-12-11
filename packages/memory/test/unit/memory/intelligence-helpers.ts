// Shared fakes for the IntelligentMemoryClient tests: Python's `object.__new__` client with a given
// IntelligenceConfig, an AsyncMock LLM, and MemoryClient.add recorded (every write).
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import { type Mock, onTestFinished, vi } from "vitest";
import {
  IntelligenceConfig,
  type IntelligenceConfigFields,
  type IntelligenceLlm,
  IntelligentMemoryClient,
  MemoryClient,
  type MemoryClientAddOptions,
} from "../../../src/index.js";
import { internals } from "../../../src/intelligence.js";

/** A client that never initializes a provider, with the given IntelligenceConfig fields. */
export function intelClient(
  config: Partial<IntelligenceConfigFields> = {},
): IntelligentMemoryClient {
  return new IntelligentMemoryClient({
    autoInitialize: false,
    intelligenceConfig: new IntelligenceConfig(config),
  });
}

/** An LLM whose chat() resolves to `{content: reply}`, or rejects with `raises`. */
export function fakeLlm(reply: string | null, raises?: Error): IntelligenceLlm & { chat: Mock } {
  const chat = raises
    ? vi.fn().mockRejectedValue(raises)
    : vi.fn().mockResolvedValue({ content: reply });
  return { chat } as IntelligenceLlm & { chat: Mock };
}

export interface Write {
  messages: unknown;
  options: MemoryClientAddOptions;
}

/** Records every MemoryClient.add (the intelligent client's writes) and skips the profile pause. */
export function recordWrites(): Write[] {
  const writes: Write[] = [];
  const add = vi
    .spyOn(MemoryClient.prototype, "add")
    .mockImplementation(async (messages, options = {}) => {
      writes.push({ messages, options });
      return undefined as never;
    });
  const sleep = vi.spyOn(internals, "sleep").mockResolvedValue();
  onTestFinished(() => {
    add.mockRestore();
    sleep.mockRestore();
  });
  return writes;
}

/** WARNING-and-above messages of the continuum.memory.intelligence logger. */
export function intelWarnings(): () => string[] {
  const logs = captureLogs({ logger: "continuum.memory.intelligence" });
  return () => logs.records.filter((r) => r.levelno >= 30).map((r) => r.getMessage());
}

/** The `memory_type` of a write's metadata ("fact" for the base write). */
export const kindOf = (w: Write): string =>
  ((w.options.metadata as Record<string, unknown> | null)?.memory_type as string) ?? "fact";
