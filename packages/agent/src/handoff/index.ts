// Port of continuum/agent/handoff/__init__.py: handoff management with history summarization.
export {
  defaultHistoryMapper,
  extractNestedHistory,
  flattenNestedHistory,
  formatMessageForSummary,
  getHistoryMarkers,
  type HistoryMessage,
  HistorySummarizer,
  type HistorySummarizerInit,
  resetHistoryMarkers,
  type SummarizerLLMClient,
  setHistoryMarkers,
  summarizeConversation,
} from "./history.js";
export {
  type HandoffAgent,
  HandoffManager,
  type HandoffManagerInit,
  type PrepareHandoffOptions,
} from "./manager.js";
