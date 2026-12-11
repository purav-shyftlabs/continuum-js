// Ported from playground/gateway-multi-agent-shop/workflows.py, section 11: the System One modes.
// The same workflows (router, loop, reflection, supervised) with the SDK's System One seams turned
// on. Which backend answers is whatever .env names in SYSTEM_ONE_BACKEND; none of these set their
// own. Without one they refuse to run (systemOneUnavailable) rather than quietly run the plain
// workflow.
import {
  type ReflectionConfig,
  type ReflectionConfigInit,
  RouterConfig,
  TerminationConfig,
  TerminationType,
} from "@shyftlabs/continuum-agent";
import type {
  LoopAgent,
  RouterAgent,
  SupervisedConfig,
  SupervisedConfigInit,
} from "@shyftlabs/continuum-agent/workflow";
import {
  ContextVar,
  getLogger,
  Handler,
  LEVELS,
  type LogRecord,
  redactSensitiveValues,
  settings,
} from "@shyftlabs/continuum-core";
import { resolveClassifier, SystemOneError } from "@shyftlabs/continuum-system-one";
import { makeClarifyAgent } from "../agents.ts";
import { LoopShop, ReflectionShop, RouterShop, SupervisedShop } from "./modes.ts";

// Loggers whose lines record a System One decision, its fallback, or the kill switch, and, for
// reflection, each attempt and the critic's verdict, so a draft's System One score can be shown
// next to what the critic then said. A System One mode appends this message's lines to its reply.
const SYSTEM_ONE_LOGGERS = [
  "continuum.agent.workflow.router",
  "continuum.agent.workflow.loop",
  "continuum.agent.workflow._quality_gate",
  "continuum.agent.workflow.reflection",
  "continuum.agent.workflow.supervised",
];
const SYSTEM_ONE_WORDS = ["decided_by=", "System One", "SYSTEM_ONE_DISABLED"];
const capture = new ContextVar<string[] | null>("system_one_capture", { default: null });
const hasWord = (line: string): boolean => SYSTEM_ONE_WORDS.some((w) => line.includes(w));

/**
 * Collect lines logged by the message being answered: the ContextVar keeps another request's lines
 * out of this reply. Each mode picks the ones it shows (`_notes`).
 */
class CaptureSystemOne extends Handler {
  emit(record: LogRecord): void {
    capture.get()?.push(record.getMessage());
  }
}

const captureHandler = new CaptureSystemOne(LEVELS.INFO);
for (const name of SYSTEM_ONE_LOGGERS) getLogger(name).addHandler(captureHandler);

/** What .env says about System One, for the UI and /status. */
export interface SystemOneStatus {
  configured: boolean;
  ready: boolean;
  problem: string | null;
  backend: string | null;
  disabled: boolean;
}

/**
 * What .env says about System One. `configured` is only that a backend is named; `ready` is that
 * it can be built: a backend missing its API key is named but cannot answer, and the modes would
 * be offered while every System One decision failed and fell back. Building it sends nothing (the
 * instance is cached for the calls that do).
 */
export function systemOneStatus(): SystemOneStatus {
  const backend = settings.systemOneBackend || null;
  let problem: string | null = null;
  if (backend === null) {
    problem = "Set SYSTEM_ONE_BACKEND in .env to enable the System One modes.";
  } else {
    try {
      resolveClassifier(backend);
    } catch (e) {
      if (!(e instanceof SystemOneError)) throw e;
      // The message alone: toString() adds the error code and context.
      problem = redactSensitiveValues(e.message);
    }
  }
  return {
    configured: backend !== null,
    ready: problem === null,
    problem,
    backend,
    disabled: Boolean(settings.systemOneDisabled),
  };
}

/** A System One mode's reply: `chat`'s reply, then the System One decisions made for it. */
async function systemOneChat(
  notesOf: (lines: string[]) => string[],
  chat: () => Promise<string>,
): Promise<string> {
  const lines: string[] = [];
  const reply = await capture.run(lines, chat);
  const status = systemOneStatus();
  let header = `[System One · ${status.backend}]`;
  if (status.disabled) header += " SYSTEM_ONE_DISABLED is set: the LLM decided";
  let notes = notesOf(lines);
  if (notes.length === 0) notes = ["no System One decision was made"];
  return `${reply}\n\n${header}\n${notes.map((n) => `• ${n}`).join("\n")}`;
}

/** The System One lines, as logged. */
const systemOneLines = (lines: string[]): string[] => lines.filter(hasWord);

export class RouterSystemOneShop extends RouterShop {
  static override systemOne = true;

  override chat(message: string, userId: string, conversationId: string): Promise<string> {
    return systemOneChat(systemOneLines, () => super.chat(message, userId, conversationId));
  }

  override _buildWorkflow(): void {
    super._buildWorkflow();
    // An unsure router asks rather than guesses. Below the confidence floor (and for "none", or a
    // classifier failure) the request reaches the fallback; support-agent, the plain router's
    // fallback, is a real route with no tools and answered "I can't assist with adding items to
    // your cart" to a find-and-add request. support-agent stays a route. And support-agent no
    // longer claims unclear requests: its route said "... greetings, unclear intent", so a vague
    // message could be routed to it with full confidence instead of reaching the clarifier.
    const router = this._agent as RouterAgent;
    for (const route of router.routes) {
      if (route.agentName === "support-agent") {
        route.description = route.description.replace(", unclear intent", "");
      }
    }
    const clarify = makeClarifyAgent(this.config.model, this.config.gatewayMode);
    clarify.config.sessionHistoryTurns = 0;
    this._specialistAgents["clarify-agent"] = clarify;
    router.fallbackAgentName = "clarify-agent";
  }

  override _routerConfig(): RouterConfig {
    // TypeSafe's intent-routing floor: below confidence 0.5 the top route is not acted on and the
    // request goes to the fallback.
    return new RouterConfig({
      routingStrategy: "system_one_classifier",
      systemOneMinConfidence: 0.5,
    });
  }
}

const MAX_ITERATIONS = /Loop reached max iterations/;

export class LoopSystemOneShop extends LoopShop {
  static override systemOne = true;

  override chat(message: string, userId: string, conversationId: string): Promise<string> {
    return systemOneChat(
      (lines) => this._notes(lines),
      () => super.chat(message, userId, conversationId),
    );
  }

  override _termination(): TerminationConfig {
    return new TerminationConfig({
      type: TerminationType.SYSTEM_ONE_CLASSIFIER,
      maxIterations: 5,
    });
  }

  /**
   * Each check, then whether the loop finished or ran out of rounds: five "continue" lines alone
   * do not say the loop stopped at its cap.
   */
  _notes(lines: string[]): string[] {
    const notes = systemOneLines(lines);
    if (lines.some((ln) => MAX_ITERATIONS.test(ln))) {
      const cap = (this._agent as LoopAgent).termination.maxIterations;
      notes.push(`stopped at max_iterations=${cap} without completing`);
    }
    return notes;
  }
}

const ATTEMPT = /attempt (\d+) \/ \d+/;
const GATE_SCORE =
  /decided_by=system_one .*?p_pass=([\d.]+) threshold=([\d.]+) -> (pass|ask the LLM judge)/;
const GATE_FAILED = /System One quality check failed \((\w+)\)/;
const CRITIC = /outcome=(PASS|NEEDS IMPROVEMENT)/;

/** "System One p_pass 0.96 (≥ 0.9)" and whether it passed, from a quality-gate line. */
function gateScore(m: RegExpExecArray): [string, boolean] {
  const [, pPass, threshold, to] = m;
  const passed = to === "pass";
  const bar = passed ? `≥ ${threshold}` : `needs ≥ ${threshold}`;
  return [`System One p_pass ${pPass} (${bar})`, passed];
}

interface Draft {
  n: number;
  s1: string | null;
  passed: boolean;
  critic: string | null;
}

export class ReflectionSystemOneShop extends ReflectionShop {
  static override systemOne = true;

  override chat(message: string, userId: string, conversationId: string): Promise<string> {
    return systemOneChat(
      (lines) => this._notes(lines),
      () => super.chat(message, userId, conversationId),
    );
  }

  override _reflectionConfig(extra: ReflectionConfigInit = {}): ReflectionConfig {
    return super._reflectionConfig({ verdictMode: "system_one_classifier", ...extra });
  }

  /**
   * One line per draft: System One's score, then what the critic said. The critic's reason is
   * content and is not shown, only its outcome.
   */
  _notes(lines: string[]): string[] {
    const drafts: Draft[] = [];
    const unpaired: string[] = []; // System One lines this format does not recognise
    const current = (): Draft => {
      if (drafts.length === 0) drafts.push({ n: 1, s1: null, passed: false, critic: null });
      return drafts[drafts.length - 1] as Draft;
    };
    for (const line of lines) {
      const [attempt, score, failed, critic] = [ATTEMPT, GATE_SCORE, GATE_FAILED, CRITIC].map(
        (re) => re.exec(line),
      );
      if (attempt && line.includes("ReflectionAgent")) {
        drafts.push({ n: Number(attempt[1]), s1: null, passed: false, critic: null });
      } else if (score) {
        const d = current();
        [d.s1, d.passed] = gateScore(score);
      } else if (line.includes("decided_by=legacy (SYSTEM_ONE_DISABLED)")) {
        current().s1 = "System One off (SYSTEM_ONE_DISABLED)";
      } else if (failed) {
        current().s1 = `System One failed (${failed[1]})`;
      } else if (critic) {
        current().critic = `critic: ${critic[1]}`;
      } else if (line.includes("critique unavailable")) {
        current().critic = "critic: unavailable, returned unverified";
      } else if (hasWord(line) && !line.includes("passed by the System One")) {
        unpaired.push(line);
      }
    }
    const notes = drafts.map((d) => {
      if (d.passed) return `draft ${d.n}: ${d.s1} → passed, no critic call`;
      if (d.s1 === null && d.critic === null) {
        return `draft ${d.n}: last attempt, returned without a check`;
      }
      return `draft ${d.n}: ${d.s1 ?? "System One not asked"} → ${d.critic ?? "no verdict"}`;
    });
    return [...notes, ...unpaired];
  }
}

const S_ATTEMPT = /SupervisedSequential step (\d+)\/\d+ '.*?' — attempt (\d+)/;
const S_SCORE = /SupervisedSequential step \d+ '.*?' score=([\d.]+) \(threshold=([\d.]+)\)/;

interface Attempt {
  step: number;
  n: number;
  s1: string | null;
  passed: boolean;
  judge: string | null;
}

export class SupervisedSystemOneShop extends SupervisedShop {
  static override systemOne = true;

  override chat(message: string, userId: string, conversationId: string): Promise<string> {
    return systemOneChat(
      (lines) => this._notes(lines),
      () => super.chat(message, userId, conversationId),
    );
  }

  override _supervisedConfig(extra: SupervisedConfigInit = {}): SupervisedConfig {
    return super._supervisedConfig({ verdictMode: "system_one_classifier", ...extra });
  }

  /**
   * One line per step attempt: System One's score, then the supervisor's. The supervisor's
   * feedback is content and is not shown, only its score.
   */
  _notes(lines: string[]): string[] {
    const attempts: Attempt[] = [];
    const unpaired: string[] = [];
    const current = (): Attempt => {
      if (attempts.length === 0) {
        attempts.push({ step: 1, n: 1, s1: null, passed: false, judge: null });
      }
      return attempts[attempts.length - 1] as Attempt;
    };
    for (const line of lines) {
      const [attempt, gate, failed, judged] = [S_ATTEMPT, GATE_SCORE, GATE_FAILED, S_SCORE].map(
        (re) => re.exec(line),
      );
      if (attempt) {
        attempts.push({
          step: Number(attempt[1]),
          n: Number(attempt[2]),
          s1: null,
          passed: false,
          judge: null,
        });
      } else if (gate) {
        const d = current();
        [d.s1, d.passed] = gateScore(gate);
      } else if (line.includes("decided_by=legacy (SYSTEM_ONE_DISABLED)")) {
        current().s1 = "System One off (SYSTEM_ONE_DISABLED)";
      } else if (failed) {
        current().s1 = `System One failed (${failed[1]})`;
      } else if (judged) {
        const [, score, threshold] = judged;
        const ok = Number(score) >= Number(threshold);
        const bar = ok ? `passes ≥ ${threshold}` : `needs ≥ ${threshold}`;
        current().judge = `supervisor: score ${score} (${bar})`;
      } else if (line.includes("below threshold") && line.includes("retrying")) {
        const d = current();
        d.judge = `${d.judge ?? "supervisor: below threshold"}, retried`;
      } else if (line.includes("exhausted retries")) {
        const d = current();
        d.judge = `${d.judge ?? "supervisor: below threshold"}, retries exhausted`;
      } else if (line.includes("supervisor could not score")) {
        current().judge = "supervisor: could not score, kept unscored";
      } else if (hasWord(line)) {
        unpaired.push(line);
      }
    }
    const notes = attempts.map((d) => {
      const head = `step ${d.step}, attempt ${d.n}`;
      if (d.passed) return `${head}: ${d.s1} → passed, no supervisor call`;
      return `${head}: ${d.s1 ?? "System One not asked"} → ${d.judge ?? "no verdict"}`;
    });
    return [...notes, ...unpaired];
  }
}
