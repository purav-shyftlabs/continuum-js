// handoff conformance (02-WP3): fixtures/handoff against @shyftlabs/continuum-agent's handoff history and
// manager, and the System One approval handler (byte-exact text, spec 02 sections 3.5 and 3.6).
import { type IContainer, setContainerLocator, settings } from "@shyftlabs/continuum-core";
import {
  clearClassifierCache,
  SystemOneBackendError,
  SystemOneCapabilities,
  type SystemOneClassifier,
  SystemOneRawResult,
} from "@shyftlabs/continuum-system-one";
import { ToolApprovalRequest } from "../../../packages/agent/src/approval.js";
import {
  extractNestedHistory,
  formatMessageForSummary,
  type HandoffAgent,
  HandoffManager,
  HistorySummarizer,
  summarizeConversation,
} from "../../../packages/agent/src/handoff/index.js";
import { systemOneApprovalHandler } from "../../../packages/agent/src/system-one-approval.js";
import { HandoffData, type HistorySummarizationMode } from "../../../packages/agent/src/types.js";
import { defineArea } from "./cases.js";

// biome-ignore lint/suspicious/noExplicitAny: case inputs are arbitrary JSON
type Any = any;

/** Python errors keep their class name in `name`; the runner compares it as `pyName`. */
const py = (e: unknown): never => {
  throw Object.assign(e as Error, { pyName: (e as Error).name });
};

/** A System One backend answering P(risky) = p; p null means the backend is down. */
function scripted(p: number | null, model: string): SystemOneClassifier {
  return {
    name: "fake",
    model,
    capabilities: new SystemOneCapabilities({
      question_types: ["binary"],
      max_questions: null,
      structured_state: true,
      egress: "local",
      calibrated: false,
    }),
    async classify(_state, questions) {
      if (p === null) throw new SystemOneBackendError("down", { backend: "fake" });
      const ids = Object.keys(questions);
      return new SystemOneRawResult({
        distributions: Object.fromEntries(ids.map((q) => [q, { true: p, false: 1 - p }])),
        raw_confidence: {},
        model,
        usage: {},
      });
    },
  } as SystemOneClassifier;
}

async function approve(i: Any): Promise<unknown> {
  const backend = scripted(i.p_risky, i.model);
  const live = settings as unknown as Record<string, unknown>;
  const saved = [live.systemOneBackend, live.systemOneDisabled];
  live.systemOneBackend = null;
  live.systemOneDisabled = false;
  clearClassifierCache();
  setContainerLocator(
    () =>
      ({
        systemOneClassifier: backend,
        hasSystemOneClassifier: () => true,
      }) as unknown as IContainer,
  );
  try {
    let handler: ReturnType<typeof systemOneApprovalHandler>;
    try {
      handler = systemOneApprovalHandler({
        autoApproveTools: i.auto_approve_tools,
        noAutoApproveWithLabels: i.no_auto_approve_with_labels,
        autoApproveBelow: i.auto_approve_below,
      });
    } catch (e) {
      return py(e);
    }
    live.systemOneDisabled = i.disabled;
    const d = await handler(
      new ToolApprovalRequest({
        toolName: i.tool_name,
        arguments: { a: 1 },
        agentName: "banker",
        runId: "r1",
        dataLabels: new Set(i.data_labels),
      }),
    );
    return { approved: d.approved, reviewer: d.reviewer, reason: d.reason, deferred: d.deferred };
  } finally {
    [live.systemOneBackend, live.systemOneDisabled] = saved;
    setContainerLocator(null);
  }
}

function build(i: Any): unknown {
  const data = new HandoffData({
    handoffId: "h1",
    fromAgent: i.from_agent,
    toAgent: "b",
    reason: i.reason,
    context: i.context,
    history: i.history,
  });
  const target = { instructions: i.instructions, getToolsForLlm: () => i.tools } as unknown;
  return new HandoffManager().buildHandoffMessages(data, target as HandoffAgent, i.session_id);
}

defineArea("handoff", {
  "format-message": (i) => {
    try {
      return formatMessageForSummary(i.message, i.include_tool_calls);
    } catch (e) {
      return py(e);
    }
  },
  "text-summary": (i) =>
    new HistorySummarizer({
      maxLength: i.max_length,
      includeToolCalls: i.include_tool_calls,
    }).textSummary(i.messages),
  "summary-prompt": (i) =>
    new HistorySummarizer({ includeToolCalls: i.include_tool_calls }).buildSummaryPrompt(
      i.messages,
    ),
  "summarize-conversation": (i) =>
    summarizeConversation(i.messages, i.mode as HistorySummarizationMode, i.recent_turns),
  "extract-nested": (i) => extractNestedHistory(i),
  "build-messages": build,
  approval: approve,
});
