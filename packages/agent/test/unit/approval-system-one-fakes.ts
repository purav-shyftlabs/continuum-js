// TS-only: shared fakes for the ported test_approval_system_one.py suites (container, scripted
// classifier, requests, human reviewers, generators).
import { type IContainer, setContainerLocator } from "@shyftlabs/continuum-core";
import {
  clearClassifierCache,
  SystemOneBackendError,
  type SystemOneClassifier,
} from "@shyftlabs/continuum-system-one";
import { FakeClassifier, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, type Mock, vi } from "vitest";
import {
  __resetApprovalStateForTests,
  ToolApprovalDecision,
  type ToolApprovalHandler,
  ToolApprovalRequest,
} from "../../src/index.js";
import {
  type SystemOneApprovalHandler,
  type SystemOneApprovalHandlerOptions,
  systemOneApprovalHandler,
} from "../../src/system-one-approval.js";

let classifier: SystemOneClassifier | null = null;

/** Per test: no backend, kill switch off, and a container whose classifier `use()` sets. */
export function useApprovalContainer(): void {
  beforeEach(() => {
    overrideSettings({ systemOneBackend: null, systemOneDisabled: false });
    classifier = null;
    clearClassifierCache();
    setContainerLocator(
      () =>
        ({
          get systemOneClassifier() {
            return classifier;
          },
          hasSystemOneClassifier: () => classifier !== null,
        }) as unknown as IContainer,
    );
  });
  afterEach(() => {
    setContainerLocator(null);
    clearClassifierCache();
    __resetApprovalStateForTests();
  });
}

/** Installs `c` as the container's System One backend. */
export function setClassifier(c: SystemOneClassifier | null): void {
  classifier = c;
}

export const runAsync = (p: Parameters<typeof fc.assert>[0]): Promise<void> =>
  fc.assert(p, { numRuns: 15 }) as Promise<void>;

export const ident: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9_]{0,12}$/);
export const args: fc.Arbitrary<Record<string, unknown>> = fc.dictionary(
  ident,
  fc.oneof(fc.integer(), fc.string(), fc.boolean()),
);
export const label: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z_]{0,10}$/);
/** A probability strictly below `t`. */
export const below = (t: number): fc.Arbitrary<number> =>
  fc.double({ min: 0, max: t, maxExcluded: true, noNaN: true });
/** A probability at or above `t`. */
export const atOrAbove = (t: number): fc.Arbitrary<number> =>
  fc.double({ min: t, max: 1, noNaN: true });

export function use(pRisky: number, egress: "local" | "remote" = "local"): FakeClassifier {
  const backend = new FakeClassifier({
    answer: () => ({ true: pRisky, false: 1 - pRisky }),
    egress,
  });
  classifier = backend as unknown as SystemOneClassifier;
  return backend;
}

export class Down extends FakeClassifier {
  override async classify(): Promise<never> {
    throw new SystemOneBackendError("down", { backend: "fake" });
  }
}

export function request(
  over: Partial<ConstructorParameters<typeof ToolApprovalRequest>[0]> = {},
): ToolApprovalRequest {
  return new ToolApprovalRequest({
    toolName: "transfer_funds",
    arguments: { amount: 5_000_000, to: "acct-9" },
    agentName: "banker",
    runId: "r1",
    dataLabels: new Set(["external"]),
    ...over,
  });
}
export const cleanRequest = (over: Parameters<typeof request>[0] = {}): ToolApprovalRequest =>
  request({ dataLabels: new Set(), ...over });

export function human(
  approved = true,
  deferred = false,
  reviewer = "alice",
): Mock<ToolApprovalHandler> {
  return vi.fn<ToolApprovalHandler>(
    async () => new ToolApprovalDecision({ approved, reviewer, deferred }),
  );
}

/** The classifier path in isolation: every tool eligible, label rule off. */
export const handler = (
  o: Partial<SystemOneApprovalHandlerOptions> = {},
): SystemOneApprovalHandler =>
  systemOneApprovalHandler({ autoApproveTools: ["*"], noAutoApproveWithLabels: [], ...o });
/** The handler with its real defaults. */
export const rawHandler = (o: SystemOneApprovalHandlerOptions): SystemOneApprovalHandler =>
  systemOneApprovalHandler(o);
