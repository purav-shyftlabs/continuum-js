// TS-only: shared helpers for the ported test_workflows.py tests (its fixtures and helpers).
import { getLogger } from "@shyftlabs/continuum-core";
import { resetContainer } from "@shyftlabs/continuum-runtime";
import { clearClassifierCache } from "@shyftlabs/continuum-system-one";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import { afterEach, beforeEach, vi } from "vitest";
import { defaultConfig } from "../src/config.ts";
import { BaseWorkflow, MODES, RouterShop } from "../src/workflows/index.ts";

export const JEV = "openrouter:typesafe/jev-1.13";
export const SYSTEM_ONE_MODES: Record<string, string> = {
  "router-system-one": "router",
  "loop-system-one": "loop",
  "reflection-system-one": "reflection",
  "supervised-system-one": "supervised",
};

/** Like SYSTEM_ONE_BACKEND set in .env; null means unset. */
export function setBackend(spec: string | null): void {
  overrideSettings({ systemOneBackend: spec });
  resetContainer();
  clearClassifierCache();
}

/**
 * The Python `backend` fixture: the backend's key (so "configured" does not depend on the real
 * .env), the kill switch off and no backend; `configured` names JEV for every test.
 */
export function useBackend(configured: string | null = null): void {
  beforeEach(() => {
    overrideSettings({ openrouterApiKey: "test-key", systemOneDisabled: false });
    setBackend(configured);
  });
  afterEach(() => {
    clearClassifierCache();
    resetContainer();
    vi.restoreAllMocks();
  });
}

/** The Python `no_key` fixture: the backend is named in .env but its API key is not. */
export function noKey(): void {
  overrideSettings({ openrouterApiKey: null });
  clearClassifierCache();
}

/** A mode's workflow, built without connecting to anything. */
export function shop<T extends BaseWorkflow = BaseWorkflow>(mode: string): T {
  const cls = MODES[mode] as (typeof MODES)[string];
  const wf = new cls(defaultConfig);
  wf._tools = [];
  wf._toolExecutor = null;
  wf._buildWorkflow();
  return wf as T;
}

/** A logged line: a plain string is a quality-gate line; [module, line] logs on that workflow module. */
export type Logged = string | [string, string];

const log = (item: Logged): void => {
  const [module, line] = typeof item === "string" ? ["_quality_gate", item] : item;
  getLogger(`continuum.agent.workflow.${module}`).info(line);
};

/**
 * A mode's reply when the workflow under it logs `logged` while answering (and `before` was logged
 * before the message arrived). The plain workflows' chat is replaced, as Python patches the classes.
 */
export async function chatWith(
  mode: string,
  { logged = [], before = [] }: { logged?: Logged[]; before?: string[] } = {},
): Promise<string> {
  const wf = shop(mode);
  for (const line of before) log(line);
  const fake = async (): Promise<string> => {
    for (const item of logged) log(item);
    return "the reply";
  };
  vi.spyOn(BaseWorkflow.prototype, "chat").mockImplementation(fake);
  if (wf instanceof RouterShop) vi.spyOn(RouterShop.prototype, "chat").mockImplementation(fake);
  return wf.chat("hi", "u", "c");
}
