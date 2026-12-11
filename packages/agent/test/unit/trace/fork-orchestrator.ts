// TS-only: the shared body of the Loop / Reflection / Supervised resumeFrom suites
// (test_trace_fork_{loop,reflection,supervised}.py): a recorded parent trace, `drive` stubbed to
// capture where the resume begins, the iteration mapping, the override and the lineage stamp.
import { type DecisionTrace, TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { expect, vi } from "vitest";
import {
  AgentResponse,
  createRunContext,
  isForkable,
  ResponseStatus,
  type RunContext,
} from "../../../src/index.js";
import type { WorkflowResumeOptions, WorkflowRunner } from "../../../src/workflow/index.js";
import { text } from "../workflow/fake-runner.js";

/** An orchestrator under test: Forkable, with a `drive` to stub. */
export interface Orchestrator {
  name: string;
  drive(
    input: string,
    runner: WorkflowRunner,
    context: RunContext,
    o: object,
  ): Promise<AgentResponse>;
  resumeFrom(o: WorkflowResumeOptions): Promise<AgentResponse>;
}

/** A parent trace of `n` stages (marker + one checkpointed LLM step each) and the LLM step ids. */
export function parentTrace(
  runId: string,
  root: string,
  labels: string[],
): [DecisionTrace, string[]] {
  const rec = new TraceRecorder(runId, root, "", { checkpoint: true });
  const ids = labels.map((label, i) => {
    rec.recordWorkflowStep(root, { stage: i, label, agentStack: [root] });
    return rec.recordLlmCall(label, 1, {
      output: `draft ${i}`,
      agentStack: [root, label],
      messagesSnapshot: [{ role: "user", content: `input ${i}` }],
    });
  });
  return [rec.buildTrace({ finalResponse: `draft ${labels.length - 1}` }), ids];
}

export function satisfiesForkable(make: () => Orchestrator): void {
  expect(isForkable(make())).toBe(true);
}

/** Resuming from a step inside stage `k` starts `drive` at `k`, with the override and lineage. */
export async function resumesAtStage(
  make: () => Orchestrator,
  labels: (n: number) => string[],
  startKey: string,
  maxStages: number,
): Promise<void> {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: maxStages }).chain((n) => fc.tuple(fc.constant(n), fc.nat(n - 1))),
      text,
      async ([n, k], edited) => {
        const o = make();
        const [parent, ids] = parentTrace(`${o.name}-parent`, o.name, labels(n));
        const captured: Record<string, unknown> = {};
        vi.spyOn(o, "drive").mockImplementation(async (input, _runner, context, opts) => {
          Object.assign(captured, opts, { currentInput: input });
          const r = new AgentResponse({
            content: "ok",
            agentName: o.name,
            status: ResponseStatus.SUCCESS,
          });
          r.runId = context.runId;
          return r;
        });
        const persisted: unknown[] = [];
        const runner = {
          ensureRecorder(context: RunContext, root: string, query = "") {
            context.recorder = new TraceRecorder(context.runId, root, query, { checkpoint: true });
            return true;
          },
          async persistDecisionTrace(context: RunContext) {
            persisted.push((context.recorder as TraceRecorder).trace);
          },
        } as unknown as WorkflowRunner;
        const ctx = createRunContext({ maxTurns: 5 });
        const resp = await o.resumeFrom({
          parentTrace: parent,
          fromStep: ids[k] as string,
          override: { replace_last_user: edited },
          runner,
          context: ctx,
        });
        // Resumes at the stage that owned the forked step, with the override applied.
        expect(captured[startKey]).toBe(k);
        expect(captured.currentInput).toBe(edited);
        expect(captured.originalInput).toBe(parent.userQuery);
        expect(resp.runId).toBe(ctx.runId);
        // Lineage stamped back to the parent.
        const t = (ctx.recorder as TraceRecorder).trace;
        expect(t.parentRunId).toBe(`${o.name}-parent`);
        expect(t.forkedFromStep).toBe(ids[k]);
        expect((t.edit as { stage: number }).stage).toBe(k);
        expect(persisted).toHaveLength(1);
      },
    ),
    { numRuns: 15 },
  );
}

/** An unknown step id is a ValueError naming it "not found". */
export async function unknownStepRaises(make: () => Orchestrator, labels: string[]): Promise<void> {
  await fc.assert(
    fc.asyncProperty(
      fc.string().filter((s) => !/^s\d+$/.test(s)),
      async (step) => {
        const o = make();
        const [parent] = parentTrace("p", o.name, labels);
        const runner = { ensureRecorder: () => false } as unknown as WorkflowRunner;
        await expect(
          o.resumeFrom({
            parentTrace: parent,
            fromStep: step,
            override: null,
            runner,
            context: createRunContext({ maxTurns: 5 }),
          }),
        ).rejects.toThrow(
          expect.objectContaining({
            name: "ValueError",
            message: expect.stringMatching(/not found/),
          }),
        );
      },
    ),
    { numRuns: 10 },
  );
}
