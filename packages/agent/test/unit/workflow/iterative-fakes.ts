// TS-only: shared fakes for the Loop / Reflection / Supervised suites (02-WP6): a container whose
// LLM client and System One backend a test sets, a scripted LLM, a scripted runner and log capture.
import { type IContainer, LEVELS, setContainerLocator } from "@shyftlabs/continuum-core";
import { clearClassifierCache, type SystemOneClassifier } from "@shyftlabs/continuum-system-one";
import { captureLogs, FakeClassifier, overrideSettings } from "@shyftlabs/continuum-test-utils";
import { afterEach, beforeEach, type Mock, vi } from "vitest";
import {
  AgentConfig,
  AgentMemoryConfig,
  AgentResponse,
  BaseAgent,
  createRunContext,
  type RunContext,
} from "../../../src/index.js";
import type { WorkflowLlmClient } from "../../../src/workflow/index.js";
import { FakeWorkflowRunner } from "./fake-runner.js";

let classifier: SystemOneClassifier | null = null;
let containerLlm: unknown = null;

/** Per test: no backend, kill switch off, and a container whose classifier / LLM a test sets. */
export function useWorkflowContainer(): void {
  beforeEach(() => {
    overrideSettings({ systemOneBackend: null, systemOneDisabled: false });
    classifier = null;
    containerLlm = null;
    clearClassifierCache();
    setContainerLocator(
      () =>
        ({
          get systemOneClassifier() {
            return classifier;
          },
          hasSystemOneClassifier: () => classifier !== null,
          get llmClient() {
            return containerLlm;
          },
        }) as unknown as IContainer,
    );
  });
  afterEach(() => {
    setContainerLocator(null);
    clearClassifierCache();
    vi.restoreAllMocks();
  });
}

/** Install `c` as the container's System One backend. */
export function setClassifier(c: unknown): void {
  classifier = c as SystemOneClassifier | null;
}

/** Install `c` as the container's LLM client. */
export function setContainerLlm(c: unknown): void {
  containerLlm = c;
}

/** A scripted backend in the container answering P(true) = `p` (a list is consumed per call). */
export function use(p: number | number[]): FakeClassifier {
  const seq = Array.isArray(p) ? [...p] : null;
  const backend = new FakeClassifier({
    answer: () => {
      const v = seq ? (seq.shift() as number) : (p as number);
      return { true: v, false: 1 - v };
    },
  });
  setClassifier(backend);
  return backend;
}

/** A scripted reply: content (null for none), or an Error to throw. */
export type LlmReply = string | null | Error;
export type FakeLlm = WorkflowLlmClient & { chat: Mock };

/** An LLM answering `replies` in order (the last one repeats); errors are thrown. */
export function llm(...replies: LlmReply[]): FakeLlm {
  let n = 0;
  const chat = vi.fn(async () => {
    const r = replies[Math.min(n++, replies.length - 1)];
    if (r instanceof Error) throw r;
    return { content: r ?? null, usage: null };
  });
  return { chat } as unknown as FakeLlm;
}

/** The `n`-th chat call's options (Python `await_args_list[n].kwargs`). */
export const chatOptions = (l: FakeLlm, n = -1): { config: Record<string, unknown> } =>
  l.chat.mock.calls.at(n)?.[1] as { config: Record<string, unknown> };
/** The `n`-th chat call's messages. */
export const chatMessages = (l: FakeLlm, n = -1): { role: string; content: unknown }[] =>
  l.chat.mock.calls.at(n)?.[0] as { role: string; content: unknown }[];

/** A runner answering `contents` in order (Python `AsyncMock(side_effect=[AgentResponse(...)])`). */
export function runnerOf(...contents: (string | null | AgentResponse)[]): FakeWorkflowRunner {
  return new FakeWorkflowRunner({
    reply: (_a, _i, n) => {
      const c = contents[n];
      return c instanceof AgentResponse ? c : new AgentResponse({ content: (c ?? null) as string });
    },
  });
}

/** A worker agent with session logging and memory search off (Python `_agent` / `_worker`). */
export const worker = (name = "writer"): BaseAgent =>
  new BaseAgent({
    name,
    instructions: "Write.",
    config: new AgentConfig({ logToSession: false }),
    memoryConfig: new AgentMemoryConfig({ searchMemories: false }),
  });

export const ctx = (sessionId: string | null = null): RunContext =>
  createRunContext({ runId: "r", sessionId });

/** Records of one continuum logger (Python `_Logs`); `messages(level)` keeps those at or above it. */
export function logsOf(name: string): { messages(level?: number): string[] } {
  const captured = captureLogs({ logger: name });
  return {
    messages: (level = 0) =>
      captured.records.filter((r) => r.levelno >= level).map((r) => r.getMessage()),
  };
}

export const WARNING: number = LEVELS.WARNING;
