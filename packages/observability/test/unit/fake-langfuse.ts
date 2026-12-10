// A recording stand-in for the `langfuse` npm client (installed with vi.mock("langfuse")).
import { type Mock, vi } from "vitest";

// biome-ignore lint/suspicious/noExplicitAny: a recording fake accepts any call
type Fn = Mock<(...args: any[]) => any>;

export class FakeLangfuse {
  static instances: FakeLangfuse[] = [];
  /** Set to make the next constructor call throw once. */
  static throwOnce: Error | null = null;

  readonly options: Record<string, unknown>;
  readonly trace: Fn = vi.fn((body: Record<string, unknown>) => ({ kind: "trace", body }));
  readonly span: Fn = vi.fn((body: Record<string, unknown>) => ({ kind: "span", body }));
  readonly generation: Fn = vi.fn((body: Record<string, unknown>) => ({
    kind: "generation",
    body,
  }));
  readonly event: Fn = vi.fn((body: Record<string, unknown>) => ({ kind: "event", body }));
  readonly score: Fn = vi.fn((body: Record<string, unknown>) => ({ kind: "score", body }));
  readonly createPrompt: Fn = vi.fn(async (body: Record<string, unknown>) => ({ prompt: body }));
  readonly getPrompt: Fn = vi.fn(async (...args: unknown[]) => ({ args }));
  readonly createDataset: Fn = vi.fn(async (body: Record<string, unknown>) => ({ dataset: body }));
  readonly getDataset: Fn = vi.fn(async (name: string) => ({ name }));
  readonly createDatasetItem: Fn = vi.fn(async (body: Record<string, unknown>) => ({ item: body }));
  readonly flushAsync: Fn = vi.fn(async () => {});
  readonly shutdownAsync: Fn = vi.fn(async () => {});
  readonly debug: Fn = vi.fn();

  constructor(options: Record<string, unknown>) {
    const err = FakeLangfuse.throwOnce;
    FakeLangfuse.throwOnce = null;
    if (err) throw err;
    this.options = options;
    FakeLangfuse.instances.push(this);
  }
}
