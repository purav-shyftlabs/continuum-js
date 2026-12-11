// Ported from playground/gateway-multi-agent-shop/workflows.py: all 10 workflow modes for the
// gateway multi-agent shop, plus System One variants of four of them (router, loop, reflection,
// supervised), and the factory.
import type { WorkflowShopConfig } from "../config.ts";
import type { BaseWorkflow } from "./base.ts";
import {
  DebateShop,
  HandoffShop,
  LoopShop,
  ParallelShop,
  PlannerShop,
  ReflectionShop,
  RouterShop,
  ScatterShop,
  SequentialShop,
  SupervisedShop,
} from "./modes.ts";
import {
  LoopSystemOneShop,
  ReflectionSystemOneShop,
  RouterSystemOneShop,
  SupervisedSystemOneShop,
  systemOneStatus,
} from "./system-one.ts";

export { BaseWorkflow, errorText } from "./base.ts";
export { ParallelCoordinatorAgent, ScatterCoordinatorAgent } from "./coordinators.ts";
export * from "./modes.ts";
export * from "./system-one.ts";

export type WorkflowClass = new (config?: WorkflowShopConfig | null) => BaseWorkflow;

export const MODES: Record<string, WorkflowClass & { systemOne: boolean }> = {
  sequential: SequentialShop,
  parallel: ParallelShop,
  loop: LoopShop,
  scatter: ScatterShop,
  supervised: SupervisedShop,
  planner: PlannerShop,
  debate: DebateShop,
  reflection: ReflectionShop,
  router: RouterShop,
  handoff: HandoffShop,
  "router-system-one": RouterSystemOneShop,
  "loop-system-one": LoopSystemOneShop,
  "reflection-system-one": ReflectionSystemOneShop,
  "supervised-system-one": SupervisedSystemOneShop,
};

const modeClass = (mode: string): (typeof MODES)[string] | undefined =>
  Object.hasOwn(MODES, mode) ? MODES[mode] : undefined;

/** Why a System One mode cannot run, or null if it can (or is not one). */
export function systemOneUnavailable(mode: string): string | null {
  const cls = modeClass(mode);
  if (!cls?.systemOne) return null;
  const status = systemOneStatus();
  if (status.ready) return null;
  const original = mode.endsWith("-system-one") ? mode.slice(0, -"-system-one".length) : mode;
  if (!status.configured) {
    return (
      `'${mode}' uses System One, but no backend is configured. Set SYSTEM_ONE_BACKEND ` +
      "in .env (e.g. SYSTEM_ONE_BACKEND=openrouter:typesafe/jev-1.13 with " +
      `OPENROUTER_API_KEY) and restart, or use '${original}'.`
    );
  }
  return (
    `'${mode}' uses System One, but ${status.backend} cannot be used: ` +
    `${(status.problem ?? "").replace(/\.+$/, "")}. Fix .env and restart, or use '${original}'.`
  );
}

export function createWorkflow(
  mode: string,
  config: WorkflowShopConfig | null = null,
): BaseWorkflow {
  const cls = modeClass(mode);
  if (!cls) {
    throw new Error(`Unknown mode '${mode}'. Choose from: ${Object.keys(MODES).join(", ")}`);
  }
  return new cls(config);
}
