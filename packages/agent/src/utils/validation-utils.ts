// Port of continuum/agent/utils/validation_utils.py: input schema validation, output scanners,
// last user prompt and the input-scanner failure text.
import {
  getLogger,
  isPlainObject,
  logContent,
  logOpts,
  pyRepr,
  pyStr,
} from "@shyftlabs/continuum-core";
import type { BaseAgent } from "../base.js";
import { ResponseStatus } from "../types/enums.js";
import { AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";

const logger = getLogger("continuum.agent.utils.validation_utils");

/** Python `type(exc).__name__`. */
function excTypeName(e: unknown): string {
  if (e instanceof Error) return e.name && e.name !== "Error" ? e.name : e.constructor.name;
  return (e as object | null)?.constructor?.name ?? "NoneType";
}

/** Python `scanner.__name__`: a function's name (`<lambda>` for an anonymous one), else null. */
function callableName(scanner: unknown): string | null {
  if (typeof scanner !== "function") return null;
  return scanner.name || "<lambda>";
}

/**
 * The content of the most recent user message (or `""`). Reads plain message dicts and message
 * objects alike.
 */
export function lastUserPrompt(messages: readonly unknown[] | null | undefined): string {
  if (!messages || messages.length === 0) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown } | null;
    if (m?.role === "user") return m.content == null ? "" : pyStr(m.content);
  }
  return "";
}

/**
 * Explain a crashed input scanner, and name the way back. Both input call sites fail closed and
 * share this wording; the escape hatch is in the message so it is discoverable mid-incident.
 */
export function scannerFailureReason(scanner: unknown, exc: unknown): string {
  const name = callableName(scanner) || pyRepr(scanner);
  return (
    `Input scanner ${name} failed (${excTypeName(exc)}: ${pyStr(exc)}). The input was ` +
    "blocked rather than passed unscanned. To accept that risk, handle the " +
    "exception inside your scanner and return (text, True, None)."
  );
}

/**
 * Run an agent's `outputScanners` over `content` and return the sanitized text. Scanners are
 * chained (each sees the previous one's output). Fail-open: a scanner that throws is logged and
 * skipped. Shared by the non-streaming finalizer and the streaming runner.
 */
export function applyOutputScanners(agent: BaseAgent, prompt: string, content: string): string {
  const scanners = agent.config?.outputScanners;
  if (!(scanners && scanners.length > 0 && content)) return content;
  let sanitized = content;
  for (const scanner of scanners) {
    try {
      const out = scanner(prompt, sanitized);
      // Python unpacks a 3-tuple: anything else raises and leaves the content as it was.
      if (!Array.isArray(out) || out.length !== 3)
        throw new TypeError("expected 3 values to unpack");
      sanitized = out[0];
    } catch (e) {
      logger.warning(
        "Output scanner %s failed (fail-open): %s",
        callableName(scanner) ?? pyRepr(scanner),
        e,
      );
    }
  }
  return sanitized;
}

/** Python tuple repr of a validation error location, e.g. `('input',)`. */
function tupleRepr(path: readonly (string | number)[]): string {
  return `(${path.map((p) => pyRepr(p)).join(", ")}${path.length === 1 ? "," : ""})`;
}

/**
 * Validate input against the agent's `inputSchema`. Returns `null` when valid (or when there is no
 * schema), or an error AgentResponse listing each failed field. Unexpected errors are logged and
 * the run continues (`null`).
 */
export async function validateInput(
  agent: BaseAgent,
  input: string | readonly unknown[],
  context: RunContext,
): Promise<AgentResponse | null> {
  const schema = agent.inputSchema;
  if (schema == null) return null;
  try {
    let content: unknown = "";
    if (typeof input === "string") content = input;
    else if (Array.isArray(input) && input.length > 0) {
      const last: unknown = input[input.length - 1];
      if (isPlainObject(last)) content = "content" in last ? last.content : "";
      else if (typeof last === "object" && last !== null && "content" in last) {
        content = (last as { content?: unknown }).content || "";
      } else content = pyStr(last);
    }
    let data: unknown;
    try {
      if (typeof content !== "string") throw new TypeError("the JSON object must be str");
      data = JSON.parse(content);
    } catch {
      data = { input: content };
    }

    const parsed = schema.schema.safeParse(data);
    if (parsed.success) {
      logger.debug("Input validation passed for agent %s", agent.name);
      return null;
    }
    const issues = parsed.error.issues;
    // Both arguments quote the user's input, so both go through logContent.
    logger.warning(
      "Input validation failed for agent %s: %s",
      agent.name,
      logContent(parsed.error.message),
      logOpts({ extra: { errors: logContent(issues) } }),
    );
    const lines = issues.map((i) => `- ${tupleRepr(i.path)}: ${i.message || "unknown error"}`);
    // shortcut: pydantic's ValidationError text is approximated (count, model name, loc + msg).
    const n = issues.length;
    const summary = [
      `${n} validation error${n === 1 ? "" : "s"} for ${schema.name}`,
      ...issues.map((i) => `${i.path.join(".")}\n  ${i.message}`),
    ].join("\n");
    return new AgentResponse({
      content: `I couldn't process your request due to invalid input:\n${lines.join("\n")}`,
      runId: context.runId,
      agentName: agent.name,
      status: ResponseStatus.ERROR,
      error: `Input validation failed: ${summary}`,
      errorType: "ValidationError",
      traceId: context.traceId,
    });
  } catch (e) {
    logger.error("Unexpected error during input validation: %s", e);
    return null;
  }
}
