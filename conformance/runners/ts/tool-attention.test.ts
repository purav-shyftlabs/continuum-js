// tool-attention conformance (spec 04 section 3 item 10) against @shyftlabs/continuum-tools' attention (04-WP5):
// the Milvus summary text, the Phase 1 summary message, the user-query pick and the routing rules.
import { compareCodePoints } from "@shyftlabs/continuum-core";
import {
  buildSummaryText,
  extractUserQuery,
  ToolAttentionConfig,
  ToolAttentionRouter,
  toolName,
  toolSummary,
} from "../../../packages/tools/src/attention/index.js";
import { defineArea } from "./cases.js";

defineArea("tool-attention", {
  "tool-summary": (i) => toolSummary(i),
  "summary-text": (i) => buildSummaryText(i),
  "user-query": (i) => extractUserQuery(i),
  route: async (i) => {
    const router = new ToolAttentionRouter(
      new ToolAttentionConfig({
        k: i.k,
        minTools: i.min_tools,
        alwaysPromote: [...i.always_promote],
      }),
    );
    router._initialized = true;
    router._registry._ready = true;
    let searchedK: number | null = null;
    router._registry.search = async (_q: string, k: number) => {
      searchedK = k;
      return i.hits;
    };
    const metadata: Record<string, unknown> = {};
    const result = await router.route([{ role: "user", content: i.query }], i.tools, { metadata });
    const promoted = metadata.promoted_tools as Set<string> | undefined;
    return {
      result: result === null ? null : result.map(toolName),
      promoted: promoted ? [...promoted].sort(compareCodePoints) : null,
      searched_k: searchedK,
    };
  },
});
