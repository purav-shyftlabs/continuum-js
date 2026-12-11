# 02 — Agent orchestration (workflow, smart_layer, handoff, trace, persistence, system_one_approval)

Source: `shyftlabs/continuum` v2.1.0, `src/continuum/agent/{workflow,smart_layer,handoff,trace,persistence}/` and `src/continuum/agent/system_one_approval.py`.
36 Python files, 9,964 lines, all read in full for this spec.

| Sub-package | Files | Lines |
|---|---|---|
| `agent/workflow/` | 13 | 6,407 |
| `agent/smart_layer/` | 10 | 900 |
| `agent/handoff/` | 3 | 1,043 |
| `agent/trace/` | 7 | 880 |
| `agent/persistence/` | 2 | 491 |
| `agent/system_one_approval.py` | 1 | 243 |
| **Total** | **36** | **9,964** |

---

## 1. Overview

### 1.1 What this group does

- **Workflow orchestrators** (`workflow/`). These are composite agents. Each one subclasses `BaseAgent`, and `AgentRunner` calls its `execute(input_text, runner, context, ...)`. Each drives sub-agents through `runner.run(agent=..., input=..., context=...)`:
  - `SequentialAgent`: a pipeline. Each stage gets the previous output, or the full history when `pass_full_history`. Prior steps 1..N-2 go into `context.metadata["pipeline_context"]`.
  - `ParallelAgent`: the same input goes to every agent at once, with a timeout. Results are merged by `MergeStrategy`.
  - `DAGAgent`: dependency-gated stages that run concurrently. Gating uses per-stage events plus an abort event on FAIL_FAST.
  - `LoopAgent`: repeats one agent until a termination condition fires (LLM_DECISION / TOOL_CALL / OUTPUT_MATCH / CUSTOM / SYSTEM_ONE_CLASSIFIER).
  - `ReflectionAgent`: generate, then critique (LLM, optionally System One first), then retry with feedback.
  - `SupervisedSequentialAgent`: a sequential pipeline. A supervisor LLM scores each step 0..1, and low scores are retried with feedback. System One can pre-approve.
  - `ScatterAgent`: an LLM splits the input into N slices. Branches run concurrently, then the results are gathered and merged.
  - `DebateAgent`: pro and con run concurrently, an optional per-side summarisation follows, and then the judge runs.
  - `PlannerAgent`: one LLM call writes a JSON plan, then the steps run. It has single-agent or agent-pool mode, optional replanning after each step, and replan on failure.
  - `RouterAgent`: routes to a registered specialist. Strategies are `custom_router`, `rule_based`, `llm`, `hybrid`, `system_one_classifier` and `model_tier` (the smart layer).
  - All orchestrators except DAG own one decision trace (`runner.ensure_recorder` / `runner.persist_decision_trace`). They mark stages with `WORKFLOW_STEP` steps and implement `Forkable.resume_from(...)` for "what-if" replays. The concurrent ones (Parallel/Scatter/Debate) record each branch into an isolated recorder and `absorb` the branches back in a fixed order.
  - Shared helpers: `_forkable.py` (trace segmentation, resumed input, lineage, branch recorders, cached branch outputs) and `_quality_gate.py` (the System One "may only approve" gate).
- **Smart layer** (`smart_layer/`): the `RouterAgent` `routing_strategy="model_tier"` path. It classifies a request into a product tier (nano/fast/balanced/specialist/frontier) through forced tier, fixed modes, keyword heuristics, or a classifier LLM (host `gpt-4o-mini`, remote HF Qwen, or local Qwen). It then resolves the model per tier and runs one completion, streamed or not, returning a routing payload.
- **Handoff** (`handoff/`): `HandoffManager` validates handoffs (depth, cycle, allowed), prepares `HandoffData` (history summarisation with fencing of untrusted content), builds the target agent's message list (filters orphan tool messages, puts SDK scaffolding in system and model-authored reason/context in a fenced user block), creates handoff events, and traces handoffs as observability events. `HistorySummarizer` and its helpers handle FULL / RECENT_N / SUMMARY / HYBRID summarisation and the parsing of nested history markers.
- **Decision trace** (`trace/`): `DecisionStep` / `DecisionTrace` (schema v2, JSON round-trip, redaction, metrics), `TraceRecorder` (in-memory append, span-id stamping, `absorb` for ordered capture), `TraceStore` backends (Null, InMemory, Redis JSON with TTL), `apply_override` (fork edits), `diff_traces`, and config helpers driven by `DECISION_TRACE_*` settings.
- **Run-state persistence** (`persistence/`): `RunStateManager` keeps `RunState` in Redis with a TTL, plus session and user index sets and global singleton helpers.
- **System One tool approval** (`system_one_approval.py`): `system_one_approval_handler(...)` builds a `ToolApprovalHandler` with three outcomes. A call is auto-approved only if the tool is in the allow list, the run carries no blocking data label, and the classifier gives `P(risky) < threshold`. Anything else is escalated to a human, or refused.

### 1.2 Public API (every exported name)

`continuum.agent.workflow.__all__` → `packages/agent/src/workflow/index.ts` must export exactly:
`DAGAgent, DAGStage, create_dag_agent, RouterAgent, SequentialAgent, create_sequential_agent, ParallelAgent, LoopAgent, ReflectionAgent, create_reflection_agent, generate_critique_prompt, PlannerAgent, create_planner_agent, SupervisedSequentialAgent, create_supervised_agent, ScatterAgent, create_scatter_agent, DebateAgent, create_debate_agent`
In TS, public functions are camelCase (`createDagAgent`, `generateCritiquePrompt`, …). The plan-wide naming rule: TS identifiers are camelCase, wire keys keep snake_case. Classes keep their names.

Public names reachable only through module paths, not in `__all__`. Each must be exported from its own TS module file, re-exported through the package subpath `@shyftlabs/continuum-agent/workflow/<module>`, and also reached by the `continuum.agent` barrel where noted:
- `workflow/dag.py`: `DAGError`, `DAGCycleError`, `DAGStageError`
- `workflow/scatter.py`: `ScatterConfig`
- `workflow/supervised.py`: `SupervisedConfig`
- `workflow/debate.py`: `DebateConfig`
- `workflow/reflection.py`: `is_pass_verdict`
- `workflow/_quality_gate.py`: `VerdictMode` (type), `VERDICT_MODES`, `QUALITY_QUESTION`, `validate_gate_settings`, `system_one_approves`. `agent/config.py` (group 01) imports `validate_gate_settings`.
- `workflow/_forkable.py`: `segment_by_markers`, `resumed_input`, `link_lineage`, `branch_recorder_context`, `branch_outputs_from_trace`. These are internal but used across modules and tests.
- factories that are not in `__all__` but are exported by `continuum.agent`: `create_loop_agent` (loop.py), `create_parallel_agent` (parallel.py), `create_router_agent` (router.py). `create_sequential_agent` is in both. `tests/unit/test_docs_agent_imports.py::test_every_workflow_factory_is_exported_beside_its_siblings` checks this, so the `@shyftlabs/continuum-agent` barrel must export every `create_*` factory.

`continuum.agent.smart_layer.__all__` → `packages/agent/src/smart-layer/index.ts`:
`CLASSIFIER_SYSTEM_PROMPT, MODEL_TIER_DEFAULT_INSTRUCTIONS, ClassifyOutcome, ModelTierResult, ProductTier, StreamYield, parse_product_tier, tier_dispatch_priority, classify_product_tier, effective_completion_model, extract_last_user_text, heuristic_tier, TierClassifierError, parse_classifier_json, parse_classifier_tier_strict, resolve_model_for_tier, run_model_tier_turn, stream_model_tier_turn`
In Python the last 11 names are lazy (`__getattr__`) to avoid an import cycle with `RouterAgent`. In TS, export them statically. Mind the cycle note in §4.6: `runner-facade.ts` may import `RouterAgent` only with `import type`.
Other module-level public names: `types.py` → `TierClassifierMode`, `ClassifierSkipReason`, `PRODUCT_TIERS`; `defaults.py` → `DEFAULT_TIER_MODELS`, `default_model_for_tier`; `completion.py` → `temperature_for_tier`, `build_model_tier_messages`, `complete_non_stream`.

`continuum.agent.handoff.__all__` → `packages/agent/src/handoff/index.ts`:
`HandoffManager, HistorySummarizer, default_history_mapper, summarize_conversation, extract_nested_history, flatten_nested_history, format_message_for_summary`
Module-level public in `history.py`: `set_history_markers`, `reset_history_markers`, `get_history_markers`.

`continuum.agent.trace.__all__` → `packages/trace/src/index.ts`:
`SCHEMA_VERSION, DecisionStep, DecisionTrace, StepKind, TraceDetail, apply_override, diff_traces`
Module-level public: `types.py` → `redaction_marker`; `recorder.py` → `TraceRecorder`; `store.py` → `TraceStore` (interface), `NullTraceStore`, `InMemoryTraceStore`, `RedisTraceStore`; `config.py` → `is_trace_enabled`, `trace_detail`, `checkpoint_enabled`, `get_trace_store` (memoised; tests reset it).

`continuum.agent.persistence.__all__` → `packages/agent/src/persistence/index.ts`:
`RunStateManager, get_global_state_manager, initialize_global_state_manager`

`system_one_approval.py` (no `__all__`) → `packages/agent/src/system-one-approval.ts`:
`system_one_approval_handler`, `DEFAULT_INSTRUCTIONS`, `DEFAULT_TRUE_CRITERIA`, `DEFAULT_FALSE_CRITERIA`.

Names from this group that the `continuum.agent` barrel re-exports (group 01 owns the barrel and must import them from here): `HandoffManager, HistorySummarizer, default_history_mapper, summarize_conversation, RunStateManager, get_global_state_manager, initialize_global_state_manager, LoopAgent, ParallelAgent, PlannerAgent, ReflectionAgent, RouterAgent, SequentialAgent, create_debate_agent, create_planner_agent, create_reflection_agent, create_scatter_agent, create_supervised_agent, generate_critique_prompt, create_loop_agent, create_parallel_agent, create_router_agent, create_sequential_agent`.

### 1.3 Dependencies on other groups (what this group consumes)

| Consumed symbol (Python) | From | Used by | Contract needed in TS |
|---|---|---|---|
| `BaseAgent` (dataclass; fields `name, instructions, model, temperature, description, config(AgentConfig: session_history_turns, log_to_session), memory_config, policy_store`; methods `get_handoff(name)`, `get_tools_for_llm()`, `to_dict()`, `__post_init__`) | agent core (01) | all workflow agents, handoff manager | subclassable class with the `postInit()` hook pattern in §4.5 |
| `AgentConfig`, `AgentMemoryConfig`, `SequentialConfig`, `ParallelConfig`, `LoopConfig`, `ReflectionConfig`, `PlanningConfig`, `RouterConfig`, `DEFAULT_CRITIQUE_PROMPT` | `agent/config.py` (01) | workflow, smart_layer | field names listed in §3.9 |
| `AgentResponse, ResponseStatus, RunContext, TokenUsage(.add, total_tokens), FailStrategy, MergeStrategy, TerminationConfig, TerminationType, Route, Handoff, HandoffData, HandoffResult, HistorySummarizationMode, AgentEvent, EventType, RunState, RunStatus, generate_handoff_id` | `agent/types.py` (01) | everywhere | `RunContext.branch_copy()`, `recorder`, `metadata`, `suppress_session_log`, `priority`, `agent_stack`, `run_id`, `session_id`, `trace_id`, `data_labels`; `RunState.to_dict/from_dict/update_timestamp` |
| `SequentialWorkflowError, ParallelWorkflowError, LoopWorkflowError, PlannerWorkflowError, WorkflowError(.context dict), AgentConfigurationError, NoRouteFoundError, AgentNotFoundError, HandoffCycleDetectedError, HandoffDepthExceededError, HandoffNotAllowedError, RunStateNotFoundError, RunStatePersistenceError` | `agent/exceptions.py` (01) | workflow, handoff, persistence | constructors with the keyword args listed in §3.6 |
| `AgentRunner` duck type: `run(agent,input,context)`, `ensure_recorder(ctx, root, query)->bool`, `persist_decision_trace(ctx, resp)`, `save_turn(session_id,user_message,assistant_message,agent)`, `get_agent(name)`, `llm_client` | `agent/runner.py` (01) | workflow | define a `WorkflowRunner` TS interface in `workflow/types.ts` (new, ~30 lines) so tests can use fakes |
| `_enrich_config_for_gateway(cfg, ctx)` | `agent/execution/executor.py` (01) | `smart_layer/runner_facade.py` | export from the executor module |
| `publish_active_policy` decorator, `RunContext` type | `agent/utils/context_utils.py` (01) | every workflow `execute` | higher-order wrapper that sets the marker `publishesActivePolicy = true` on the wrapped function |
| `ToolApprovalDecision, ToolApprovalHandler, ToolApprovalRequest` | `agent/approval.py` (01) | system_one_approval | request fields `tool_name, arguments, agent_name, data_labels`; decision fields `approved, reviewer, reason` |
| `LLMClient.chat(messages, config, auto_session, priority)`, `chat_stream(messages, config)`, `LLMConfig(model, temperature, max_tokens, json_mode, api_base, api_key; model_copy(update=), with_overrides())`, `ChatMessage` | `llm/` (LLM group) | all LLM calls | `chat()` returns `{content, usage:{prompt_tokens,completion_tokens,total_tokens}}`; streaming chunks `{content}` |
| `fence_untrusted(text, tag)`, `strip_hidden_chars(text)` | `llm/untrusted_content.py` | handoff | byte-identical envelope format (owned by the LLM group) |
| `classify(state, {name: question}, spec=)`, `BinaryQuestion`, `ChoiceQuestion`, `SystemOneError` (+ subclasses), `require_backend(spec, seam=)`, `system_one_disabled()`, response `.binary(n).probability`, `.choice(n).label/.confidence/.probabilities`, `.provenance.backend/.model` | `system_one/` | loop, router, reflection, supervised, quality gate, approval | error subclasses must set `name` to the Python class name (it is shown to users) |
| `SpanScope(name, input=, metadata=)` async ctx manager with `.set_output/.set_error/.add_metadata`; `get_current_span_id()`, `get_current_trace_id()`; `get_provider_manager().is_enabled/.event(trace_id,name,metadata,level)` | `observability/` | workflow spans, recorder, handoff tracing | `withSpan(name, opts, fn)` helper; span-id/trace-id read from AsyncLocalStorage (no Langfuse import) |
| `settings` (fields in §3.8), `get_logger`, `log_content` | `config.py`, `logging/` (core) | everywhere | zod settings object read live; logger with `%s` formatting or structured |
| `get_container().llm_client` | `core/container.py` (core) | parallel/loop/reflection/router/scatter/supervised/debate/planner fallbacks | `getContainer()` that may throw; Scatter/Supervised/Debate wrap it in try |
| `Forkable` protocol | `agent/interfaces/forkable.py` (01) | all orchestrators implement `resume_from` | TS interface `Forkable` + `isForkable(x)` guard |

### 1.4 What other groups depend on from this group

- `agent/runner.py` (01): `HandoffManager`, `RunStateManager`, `run_model_tier_turn` / `stream_model_tier_turn` / `extract_last_user_text`, `parse_product_tier`, `tier_dispatch_priority`, `RouterAgent` (an isinstance check for model_tier), `TraceRecorder`, `StepKind`, `apply_override`, `is_trace_enabled`, `checkpoint_enabled`, the trace config store getters.
- `agent/execution/handoff_executor.py` (01): `HandoffManager`.
- `agent/execution/run_finalizer.py` (01): `get_trace_store`, `trace_detail`, `TraceDetail`.
- `agent/interfaces/forkable.py` (01): `DecisionTrace` type.
- `agent/services/context_service.py` (01): `RunStateManager`, `get_global_state_manager`.
- `agent/config.py` (01): `validate_gate_settings`.
- `agent/__init__.py` (01): the re-exports in §1.2.
- Group 02 is therefore a **hard prerequisite** for porting `runner.ts`, `handoff-executor.ts`, `run-finalizer.ts`, `context-service.ts` and `config.ts`. Ship `@shyftlabs/continuum-trace` (WP1), then `smart-layer`, `persistence` and `handoff` (WP2–3), before group 01's runner WPs. Ship the workflow WPs (WP4–7) after the runner exists. They can be unit-tested sooner against the `WorkflowRunner` fake interface.

### 1.5 Package placement decision

- `packages/trace/` → npm `@shyftlabs/continuum-trace`. Pure core plus an optional Redis store. Edge-safe: `ioredis` is an optional peer dependency loaded by dynamic `import()` only inside `RedisTraceStore`. It also accepts any client that matches `RedisLike {setex, get, del}`, so Upstash HTTP or `ioredis-mock` work too.
- Everything else goes in `packages/agent/src/{workflow,smart-layer,handoff,persistence}/` and `packages/agent/src/system-one-approval.ts` (npm `@shyftlabs/continuum-agent`, with subpath exports `./workflow`, `./smart-layer`, `./handoff`, `./persistence`). Workflow agents extend `BaseAgent`, and the runner references `RouterAgent` and the smart layer. Putting them in separate npm packages would create a package cycle.

---

## 2. File-by-file table

Legend for difficulty: S under 2h, M half a day, L about a day, XL more than a day of agent effort with careful parity testing.

| # | Python path | Lines | Purpose | Target TS path | Key classes / functions | Python constructs → TS translation | External deps → JS | Diff. | Notes / risks |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `agent/workflow/__init__.py` | 53 | Re-export workflow agents | `packages/agent/src/workflow/index.ts` | `__all__` (19 names) | module re-export → `export { … } from` | – | S | Must not import `runner`. Add `create*` factories not in `__all__` only in the `@shyftlabs/continuum-agent` barrel. |
| 2 | `agent/workflow/_forkable.py` | 133 | Shared fork / ordered-capture helpers | `packages/agent/src/workflow/forkable.ts` | `segment_by_markers`, `resumed_input`, `link_lineage`, `branch_recorder_context`, `branch_outputs_from_trace` | function-local imports → top-level imports; `dict[int,…]` → `Map<number,…>`; `dict.setdefault` → `if(!m.has(k)) m.set(k,v)`; `getattr(x,"messages_snapshot",None) or []` → `x?.messagesSnapshot ?? []` (also treat `[]` as empty) | – | M | `stage` taken from `decision["stage"]` must be used as-is (no type coercion). Output truthiness `if s.output:` → `pyTruthy(output)`. `str(s.output)` → `pyStr`. |
| 3 | `agent/workflow/_quality_gate.py` | 93 | System One "may only approve" gate | `packages/agent/src/workflow/quality-gate.ts` | `VerdictMode`, `VERDICT_MODES`, `QUALITY_QUESTION`, `validate_gate_settings`, `system_one_approves` | `Literal` → string union; `frozenset` → `ReadonlySet`; `sorted(VERDICT_MODES)` repr inside the error → `pyRepr([...].sort())` | system_one (internal) | S | Error text must match exactly (§3.6). Threshold range is `(0,1]`, unlike the approval handler's `(0,1)`. |
| 4 | `agent/workflow/dag.py` | 460 | Dependency-aware parallel DAG | `packages/agent/src/workflow/dag.ts` | `DAGError`, `DAGCycleError`, `DAGStageError`, `DAGStage`, `DAGAgent`(`add_stage`, `execute`, `_run_dag`, `_merge`, `_validate_no_cycles`, `to_dict`), `_wait_any`, `create_dag_agent` | `@dataclass` + `field(init=False)` → class with private `#stages = new Map()`; `asyncio.Event` → `Deferred` ({promise, resolve, isSet}); `_wait_any` → `Promise.race`; `asyncio.gather` → `Promise.all` (stage fns never reject); recursive DFS → same; `json.dumps(indent=2)` → `pyJsonDumps(obj,{indent:2})` | – | L | `results` must be a `Map` keyed in **completion order** (decides which error FAIL_FAST raises). Abort does not cancel running stages. No `ensure_recorder`, no `run_id` on the result. One shared context for all concurrent stages, no `branch_copy`. Keep as is. |
| 5 | `agent/workflow/debate.py` | 765 | Pro/con debate with judge | `packages/agent/src/workflow/debate.ts` | `DebateConfig`, `DebateAgent`(`execute`, `_execute_inner`, `_run_debaters`, `_run_judge`, `_build_judge_input`, `_invoke_judge`, `resume_from`, `_prepare_excerpts`, `_summarise_side`, `_get_llm`, `to_dict`), `create_debate_agent` | `asyncio.gather(return_exceptions=True)` → `Promise.allSettled`; nested `async def` → closure; tuple returns → tuple types; `_judge_stage` property → getter; `field(default=1, init=False)` → readonly fields; `len`/slice → code-point helpers | – | L | All three factory sub-agents share **one** `AgentConfig` instance. Keep that sharing. The truncation suffix is `"…"` (U+2026). Exception text goes into `[Pro argument unavailable: {e}]` through `pyStrErr`. |
| 6 | `agent/workflow/loop.py` | 568 | Iterate an agent until termination | `packages/agent/src/workflow/loop.ts` | `LoopAgent`(`execute`, `_drive`, `resume_from`, `_check_termination`, `_system_one_termination_check`, `_llm_termination_check`, `_build_next_input`, `to_dict`), `create_loop_agent`, `_LEADING_NOISE`, `_COMPLETE_WORD` | `while … else` → flag after the loop; `re.match` → anchored `^`; user `termination.pattern` (Python regex) → `compilePyRegex`; `callable(condition)` → `typeof === 'function'`; `hasattr(tc,"function")` → `tc?.function?.name ?? ''`; `try/finally` restore of `session_history_turns` | system_one | L | The termination condition is called synchronously and its result coerced with `Boolean()`. A Promise is truthy, as a coroutine is in Python. |
| 7 | `agent/workflow/parallel.py` | 482 | Same input to N agents concurrently | `packages/agent/src/workflow/parallel.ts` | `ParallelAgent`(`execute`, `resume_from`, `_run_agent_safe`, `_merge_results`, `_concatenate_results`, `to_dict`), `create_parallel_agent` | `asyncio.create_task` + `asyncio.wait(timeout, ALL_COMPLETED)` + `task.cancel()` → `Promise.race([allSettled, timer])` + `AbortController` per branch; `results` dict keyed by name → `Map`; `next(iter(results.values()))` → first Map value | – | XL | Cancellation semantics (§4.1). Name collisions overwrite entries in the Map. Keep that. `json.dumps({name: content}, indent=2)` with a Map → `pyJsonDumps`. A missing `content` (None) prints as `"None"` in concatenation. |
| 8 | `agent/workflow/planner.py` | 888 | Plan with LLM, then execute steps | `packages/agent/src/workflow/planner.ts` | `PlannerAgent`(`_mode`, `execute`, `_drive`, `_record_plan_marker`, `_recover_plan` (static), `resume_from`, `_generate_plan`, `_maybe_replan`, `_replan_on_failure`, `_find_agent`, `_parse_steps`, `_extract_usage`, `to_dict`), `create_planner_agent` | `re.search(..., re.DOTALL)` non-greedy → `/```(?:json)?\s*(\{.*?\})\s*```/s`; manual brace scan → same loop; `json.loads` + `data.get("steps", [])` → `JSON.parse` + `(isPlainObject(d) ? ('steps' in d ? d.steps : []) : throw)`; `@staticmethod` → `static`; `step.get(...)` on plan dicts | – | XL | Replan-on-failure may loop forever if the LLM keeps returning plans for a step that keeps failing (`continue` without incrementing `executed`). Keep it, with a comment. Stage-0 fork calls `this.execute` (the policy-publishing wrapper). The plan is embedded in the trace (`decision.plan`). |
| 9 | `agent/workflow/reflection.py` | 589 | Self-critique and retry | `packages/agent/src/workflow/reflection.ts` | `is_pass_verdict`, `ReflectionAgent`(`execute`, `_drive`, `resume_from`, `_review_criteria`, `_critique`, `to_dict`), `generate_critique_prompt`, `create_reflection_agent` | `for attempt in range(a, b+1)` → for loop; `assert response is not None` → `if (!response) throw new Error(...)`; dict return `{"verdict","usage"}` → object; `LLMConfig.with_overrides` | – | M | `_PASS_WORD` / `\b` Unicode semantics (§3.11). |
| 10 | `agent/workflow/router.py` | 636 | Route to a specialist | `packages/agent/src/workflow/router.ts` | `_names`, `RouterAgent`(`__post_init__`, `_build_routing_instructions`, `execute`, `_route_and_run`, `resume_from`, `route`, `_stamp_priority`, `_rule_based_route`, `_system_one_route`, `_llm_route`, `get_route`, `add_route`, `remove_route`, `to_dict`), `create_router_agent` | lookbehind regex → JS lookbehind with `u` flag and `[\p{L}\p{N}_-]`; `re.escape` → `escapeRegExp`; `sorted(key, reverse=True)` (stable) → `[...].sort((a,b)=>b.priority-a.priority)` (stable in V8); `re.findall(r"\w+")` → `/[\p{L}\p{N}_]+/gu`; `rstrip('. ')` → char-set rstrip helper; `dict.setdefault` on the labels dict → keep **insertion-ordered** plain object or Map | system_one | L | The only orchestrator that calls `super().__post_init__()`. `execute` tolerates `context=None` and duck-typed runners. `labels` order matters for the classifier. |
| 11 | `agent/workflow/scatter.py` | 650 | LLM split, then scatter/gather | `packages/agent/src/workflow/scatter.ts` | `ScatterConfig`, `ScatterAgent`(`execute`, `_scatter`, `_gather`, `resume_from`, `_get_slices`, `_llm_split`, `_run_agent_safe`, `_merge_results`, `_get_llm`, `to_dict`), `create_scatter_agent` | same as Parallel; `zip(strict=False)` → index loop up to `min` length; code-fence strip `content.split("```")[1]` → `content.split('```')[1]`; `slices: list[str] = json.loads` (no element type check) | – | XL | The timeout message is `"Timed out"`, unlike Parallel's `"Task timed out"`. Absorb runs inside the result loop, per branch in order. |
| 12 | `agent/workflow/sequential.py` | 393 | Pipeline | `packages/agent/src/workflow/sequential.ts` | `SequentialAgent`(`execute`, `_segment_stages`, `resume_from`, `to_dict`), `create_sequential_agent` | nested `async with SpanScope` → nested `withSpan`; `try/finally` pop of `pipeline_context`; `raise … from e` → `new XError(..., {cause: e})` + `originalError` | – | M | `resume_from` builds a tail `SequentialAgent` **without** `memory_agent`. Keep that. `context.metadata is not None` checks. |
| 13 | `agent/workflow/supervised.py` | 697 | Sequential pipeline with supervisor score gating | `packages/agent/src/workflow/supervised.ts` | `_max_tokens`, `_FIELD`, `_SCORE_FIELD`, `_FEEDBACK_FIELD`, `SupervisedConfig`(`__post_init__`, `to_dict`), `SupervisedSequentialAgent`(`execute`, `_drive`, `resume_from`, `_score_output`, `_get_llm`, `to_dict`), `create_supervised_agent` | walrus `:=` → assignment before the test; `str.splitlines()` → `pySplitlines`; `format(score,".2f")` → `toFixed(2)`; `float(m.group(1))` → `Number(...)`; `max(0,min(1,x))` | – | L | A score of exactly 0.0 never becomes `best_response` (`score > best_score` with `best_score=0.0`). This produces "produced no valid output" under FAIL_FAST. Keep it. |
| 14 | `agent/smart_layer/__init__.py` | 85 | Lazy re-exports | `packages/agent/src/smart-layer/index.ts` | `__all__`, module `__getattr__` | PEP 562 lazy `__getattr__` → static re-exports. An unknown attribute raises `AttributeError`, which has no TS equivalent: compile-time only | – | S | Watch the cycle with `workflow/router.ts` (§4.6). |
| 15 | `agent/smart_layer/classifier.py` | 198 | Tier classification | `packages/agent/src/smart-layer/classifier.ts` | `_DEFAULT_CLASSIFIER_MODEL`, `_DEFAULT_HF_ROUTER_API_BASE`, `_DEFAULT_HF_TIER_CLASSIFIER_MODEL`, `_ROUTED_HTTP_CLASSIFIER_MODES`, `_classifier_llm_config`, `classify_product_tier` | `time.perf_counter()` → `performance.now()`; `model_copy(update=)` → spread / `withOverrides`; `(x or "").strip()` → `pyStrip(x ?? '')` | – | M | Every error string is fixed text (§3.6). `qwen_local`'s `api_key` falls back to the **raw** `settings.llm_route_local_router_api_key` (can be None), not stripped. |
| 16 | `agent/smart_layer/completion.py` | 45 | Single-turn helpers | `packages/agent/src/smart-layer/completion.ts` | `temperature_for_tier`, `build_model_tier_messages`, `complete_non_stream` | trivial | – | S | `router_config: Any` duck type. |
| 17 | `agent/smart_layer/defaults.py` | 34 | Tier → model defaults and prompts | `packages/agent/src/smart-layer/defaults.ts` | `DEFAULT_TIER_MODELS`, `MODEL_TIER_DEFAULT_INSTRUCTIONS`, `CLASSIFIER_SYSTEM_PROMPT`, `default_model_for_tier` | dict keyed by enum → `Record<ProductTier,string>` | – | S | Prompt strings must be byte-identical, including the trailing `\n` of `CLASSIFIER_SYSTEM_PROMPT`. |
| 18 | `agent/smart_layer/errors.py` | 5 | Classifier error | `packages/agent/src/smart-layer/errors.ts` | `TierClassifierError(RuntimeError)` | class extends Error, `name='TierClassifierError'` | – | S | |
| 19 | `agent/smart_layer/heuristics.py` | 74 | Keyword pre-classifier | `packages/agent/src/smart-layer/heuristics.ts` | `_FRONTIER_KEYS`, `_SPECIALIST_KEYS`, `_DEEP_WORDS`, `heuristic_tier` | `s.split()` → `pySplitWs`; `len(s)` → `cpLen` | – | S | The order of checks matters: frontier keys, then specialist, then length rules. |
| 20 | `agent/smart_layer/json_parse.py` | 88 | Parse classifier output | `packages/agent/src/smart-layer/json-parse.ts` | `_TIER_RE`, `_COMPLEXITY_RE`, `_coerce_classifier_tier_from_text`, `parse_classifier_json`, `parse_classifier_tier_strict` | `re.I` → `i`; `rf"\b{name}\b"` → Unicode-aware boundary regex; `json.JSONDecodeError` → catch `SyntaxError` only; `{s[:400]!r}` → `pyRepr(cpSlice(s,0,400))` | – | S | `json.loads` accepts `NaN`/`Infinity`; `JSON.parse` does not. Here that only changes whether the regex fallback is reached, and the result is the same. |
| 21 | `agent/smart_layer/resolve.py` | 47 | Tier → concrete model | `packages/agent/src/smart-layer/resolve.ts` | `resolve_model_for_tier`, `effective_completion_model` | `a or b` (empty string falls through) → `a \|\| b` | – | S | `default_model_for_tier` always returns a value, so the `default_llm_model` fallback is dead code. Port it anyway. |
| 22 | `agent/smart_layer/runner_facade.py` | 249 | Classify, then complete (sync and stream) | `packages/agent/src/smart-layer/runner-facade.ts` | `_routing_payload`, `extract_last_user_text`, `run_model_tier_turn`, `stream_model_tier_turn` | async generator → `async function*`; `os.environ.get("ROUTER_SHADOW_MODE")` → `process.env.ROUTER_SHADOW_MODE` (truthy when non-empty); `round(x,3)` → `pyRound(x,3)` | – | M | Routing payload key order and shape are wire-visible (§3.4). `RouterAgent` is imported for typing only. |
| 23 | `agent/smart_layer/types.py` | 75 | Tier enum and result types | `packages/agent/src/smart-layer/types.ts` | `TierClassifierMode`, `ClassifierSkipReason`, `PRODUCT_TIERS`, `ProductTier`, `parse_product_tier`, `tier_dispatch_priority`, `ModelTierResult`, `ClassifyOutcome`, `StreamYield` | `str, Enum` → `const ProductTier = {nano:'nano',…} as const` + type; dataclasses → classes with defaults (keep `new ClassifyOutcome({...})` ergonomics) | – | S | `parse_product_tier` lowercases and strips. |
| 24 | `agent/handoff/__init__.py` | 25 | Re-exports | `packages/agent/src/handoff/index.ts` | `__all__` | re-export | – | S | |
| 25 | `agent/handoff/history.py` | 498 | Summarise history, nested markers | `packages/agent/src/handoff/history.ts` | module globals `_history_start/_history_end`, `_TOOL_TAG`, `_SUMMARY_TAG`, `_SUMMARIZER_SYSTEM_INSTRUCTION`, `_fence_summary`, `_format_and_fence`, `set_history_markers`, `reset_history_markers`, `get_history_markers`, `_find_turn_boundary`, `HistorySummarizer`(`summarize`, `_create_summary`, `_text_summary`, `_build_summary_prompt`), `format_message_for_summary`, `_stringify_content`, `default_history_mapper`, `summarize_conversation`, `extract_nested_history`, `_parse_summary_line`, `_split_role_and_name`, `flatten_nested_history` | `global` → module `let`; `deepcopy` → `structuredClone`; `enumerate(…, 1)`; `str.partition` → `indexOf`; `str.isdigit` → `pyIsDigit`; `str.splitlines` → `pySplitlines`; `json.dumps(ensure_ascii=False, default=str)` → `pyJsonDumps(c,{ensureAscii:false, default: pyStr})` | – | M | Truncation (`max_length-3` + `"..."`) happens **before** fencing and uses code points. The negative-index edge `user_indices[-n]` uses guards. `_text_summary` is reached from 3 places. |
| 26 | `agent/handoff/manager.py` | 520 | Validate, prepare, build and trace handoffs | `packages/agent/src/handoff/manager.ts` | `_HANDOFF_CONTEXT_TAG`, `HandoffManager`(`validate_handoff`, `detect_cycle`, `prepare_handoff`, `build_handoff_messages`, `create_handoff_event`, `should_return_to_parent`, `trace_handoff`) | `set.issubset` → `[...called].every(n => target.has(n))`; `{**first, "content": …}` → spread; `datetime.now(UTC).isoformat()` → `pyIsoformat(new Date())`; lazy imports of observability inside try → static import, with the whole body in try/catch | observability | M | `{tc.get("function",{}).get("name")}` may contain `undefined`/`None`. In Python `None` is in the set and `None in target_tool_names` holds only if some target tool lacks a name. Mirror this with `undefined` in both sets. |
| 27 | `agent/trace/__init__.py` | 35 | Re-exports (pure core) | `packages/trace/src/index.ts` | `__all__` | re-export; must not import store/recorder eagerly (Python note: importing stays cheap). In TS, tree-shakable ESM meets this | – | S | Also export `TraceRecorder`, the stores and config from subpaths `@shyftlabs/continuum-trace/recorder`, `/store`, `/config`. |
| 28 | `agent/trace/config.py` | 56 | Settings helpers, cached store | `packages/trace/src/config.ts` | `is_trace_enabled`, `trace_detail`, `checkpoint_enabled`, `get_trace_store` (`@lru_cache(maxsize=1)`) | `lru_cache` → module memo + `getTraceStore.cacheClear()`; `TraceDetail(value)` raising `ValueError` on bad input → `parseTraceDetail` throwing `ValueError`-named error | – | S | Settings are read **live** on every call (tests monkeypatch them). Falls back to Null if building the Redis store throws. |
| 29 | `agent/trace/diff.py` | 57 | Structured trace diff | `packages/trace/src/diff.ts` | `_step_view`, `diff_traces` | `!=` on `Any` (dict/list deep equality) → `pyDeepEqual` | – | S | Python `!=` is a deep compare for dicts/lists and `1 == 1.0` is true. Use a deep-equal that treats numbers numerically. |
| 30 | `agent/trace/fork.py` | 55 | `apply_override` pure edit | `packages/trace/src/fork.ts` | `apply_override` | `copy.deepcopy` → `structuredClone`; `"system" in override` → `Object.hasOwn`; `if not override` (empty dict falsy) → `!override \|\| Object.keys(override).length===0` | – | S | Order of edits: system, then set_tool_result, then replace_last_user, then append. Never mutates the input. |
| 31 | `agent/trace/recorder.py` | 313 | Collect steps, absorb branches | `packages/trace/src/recorder.ts` | `TraceRecorder`(`record`, `record_llm_call`, `record_reasoning`, `record_tool_call`, `record_handoff`, `record_memory_write`, `record_guardrail`, `record_workflow_step`, `absorb`, `build_trace`, `trace` property, `last_step_id`) | keyword-only args → options object; `sorted(set)` → `sortCodepoint([...new Set(x)])` (sorted preserves duplicates for a list input; Python `sorted(list)` keeps dups. Mirror: sort a copy, do not dedupe); `list(agent_stack) if agent_stack else []` | observability (span id only) | M | `absorb` **mutates** the step objects it absorbs (ids, parent_id, agent_stack). Add an internal `closed` flag (§4.1). |
| 32 | `agent/trace/store.py` | 132 | Trace persistence backends | `packages/trace/src/store.ts` | `TraceStore` (runtime_checkable Protocol), `NullTraceStore`, `InMemoryTraceStore`, `RedisTraceStore`(`_key`, `save`, `get`, `delete`) | Protocol → `interface TraceStore` + `isTraceStore()`; lazy `import redis.asyncio` → lazy `await import('ioredis')`; `decode_responses=True` → ioredis strings by default; `setex` → `setex`; `delete` → `del` | redis.asyncio → ioredis (optional peer) / Upstash `@upstash/redis` via the `RedisLike` adapter | M | Swallows errors on save/get/delete and logs a warning. `get` does **not** catch JSON/from_dict errors. Mirror that. Uses `db=0` and ignores `session_redis_db` and SSL. Keep. |
| 33 | `agent/trace/types.py` | 232 | Trace data model | `packages/trace/src/types.ts` | `SCHEMA_VERSION=2`, `StepKind`, `TraceDetail`, `_utcnow`, `redaction_marker`, `DecisionStep`(`to_dict`, `from_dict`, `redacted_copy`), `DecisionTrace`(`add`, `redacted_copy`, `metrics`, `to_dict`, `from_dict`) | dataclass + `asdict` → class + explicit `toDict()` emitting snake_case in field order; `replace()` → clone; `datetime` aware UTC → `Date` + `pyIsoformat`/`parsePyIsoformat`; `cls(**data)` (throws on unknown keys) → strict key check that throws `TypeError` | – | M | Byte-compat JSON shape (§3.3). `max((…), default=0)`. `asdict` deep-copies nested containers, so `toDict` must deep-clone `input/decision/output/messages_snapshot`. |
| 34 | `agent/persistence/__init__.py` | 17 | Re-exports | `packages/agent/src/persistence/index.ts` | `__all__` | re-export | – | S | |
| 35 | `agent/persistence/state.py` | 474 | RunState in Redis | `packages/agent/src/persistence/state.ts` | `RunStateManager`(`KEY_PREFIX`, `is_enabled`, `initialize`, `_get_key`, `_get_index_key`, `save`, `load`, `load_or_raise`, `update_status`, `delete`, `list_by_session`, `list_by_user`, `list_active`, `close`), `initialize_global_state_manager`, `get_global_state_manager`, module globals `_global_lock`, `_global_state_manager`, `_initialized` | sync redis-py + `asyncio.to_thread` → async ioredis; `threading.Lock` → none needed (single-threaded), but guard concurrent `initialize()` with a shared in-flight promise; sync constructor + ping → `ready` promise (§4.3); `smembers` set → array (order unspecified) | redis (sync) → ioredis | M | `list_active` uses `KEYS orchestrator:run_state:run_*`. `save` raises `RunStatePersistenceError`; others swallow. `redis_password or settings…` means `""` falls back to settings. Mirror `\|\|`. |
| 36 | `agent/system_one_approval.py` | 243 | System One approval handler factory | `packages/agent/src/system-one-approval.ts` | `DEFAULT_INSTRUCTIONS`, `DEFAULT_TRUE_CRITERIA`, `DEFAULT_FALSE_CRITERIA`, `system_one_approval_handler` (inner `escalate`, `handler`) | `fnmatch` → **port of `fnmatch.translate`** (not picomatch, §4.4); `isinstance(value,str)` guard → `typeof value === 'string'` throws `TypeError`; `Collection[str]` → `Iterable<string>` (also reject `String` objects); `setattr(handler,"taint_rule_labels",…)` → `Object.assign(handler,{taintRuleLabels})` + `handler.taint_rule_labels` alias | system_one | M | Construction-time `require_backend` throws `SystemOneNotConfiguredError`. Reason strings include Python list repr and float formatting (§3.6). |

36 rows, one per `.py` file: workflow 13 (rows 1–13), smart_layer 10 (14–23), handoff 3 (24–26), trace 7 (27–33), persistence 2 (34–35), approval 1 (36). That is 36 files and 9,964 lines; no file is skipped.

---

## 3. Behaviour that must be preserved exactly

### 3.1 Cross-cutting Python-semantics rules

These apply to every file in the group. Use shared helpers from `@shyftlabs/continuum-core/pycompat`. If the core group's plan does not deliver them, WP1 creates them in `packages/core/src/pycompat.ts`. Every helper gets its own unit tests with the edge cases below.

1. **Truthiness** (`pyTruthy`). Python treats `""`, `[]`, `{}`, `set()`, `0`, `0.0` and `None` as false. JS treats `[]` and `{}` as **truthy**. Places in this group where an empty container decides control flow:
   - `if not self.agents` (all `__post_init__`)
   - `if not messages`, `if handoff_data.history`, `if tool_calls and include_tool_calls`
   - `if not override` / `override or {}` in `apply_override`, `resume_from`
   - `if data_labels` and `if agent_stack` in the recorder
   - `if failed`, `if not successful`
   - `if remaining`, `steps if steps else None`
   - `if result.turn_count` (0 is falsy) in the Loop/Supervised/Planner save_turn guard
   - `if not self.agent and not self.agents`
   - `if st.parent_id is not None`
   - `if s.output` in `branch_outputs_from_trace`
   - `if additional_data`, `if review_criteria`, `if instruction`, `if background`, `if pipeline_history`
   - `if user_query` / `if final_response` in `redacted_copy`
   - `if self.input is not None` (identity, **not** truthiness, in `DecisionStep.redacted_copy`)
   - `if p_pass is not None`
   - `if floor is not None and selected is not None`
   - `if not raw or not raw.strip()`
   - `if content:` checks in the model_tier stream (empty string is falsy)
2. **`None` stringification** (`pyStr`). Python renders `None` as `"None"`, `True` as `"True"` and `1.0` as `"1.0"`, where JS gives `null`, `true` and `1`. The following f-strings can see a `None` `content`:
   - Parallel and Scatter `## {name}\n{resp.content}` and `### {name}\n{resp.content}`
   - Sequential `Step {j+1} ({name}): {resp.content}`
   - Supervised `Previous attempt output:\n{response.content}`
   - Reflection `Previous attempt:\n{response.content}`
   - Loop `{last_output}`
   - Planner `str(c['output'])`
   - Debate `{pro_response}` (the exception)

   Python `json.dumps` writes `None` as `null`, the same as JS.
3. **Exception stringification** (`pyStrErr`). `str(e)` is the message only, and `str(KeyError('x'))` is `"'x'"`. Every `f"...{e}"` and `str(e)` in error messages, span errors and failed maps must use `err.message` (or Python-equivalent text for wrapped errors), never `String(err)`. `type(e).__name__` maps to `err.name`, so every TS error class sets `this.name = '<PythonClassName>'`.
4. **Code-point lengths and slices** (`cpLen`, `cpSlice`). All `len(str)` and `s[:n]` / `s[a:b]` count Unicode code points, not UTF-16 units. Places that affect output or decisions:
   - `[:500]`, `[:300]`, `[:200]`, `[:100]`, `[:400]`, `[:800]` previews and prompts
   - `content[:max_chars]` (pipeline context)
   - `s[:400]` in the strict-parse error
   - history `max_length - 3`
   - debate `truncate_chars` and the `len(pro_content) > limit` decisions
   - planner `a.instructions[:100]` and `len(a.instructions) > 100`, plus `[:80]`
   - heuristics `len(s) < 80/40`

   Add a fast path: when the string has no surrogates (`!/[\uD800-\uDFFF]/.test(s)`), use native `slice`/`length`.
5. **Whitespace and lines.** `str.strip()` (`pyStrip`), `str.split()` (`pySplitWs`) and `str.splitlines()` (`pySplitlines`) use Python's whitespace set (`\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0  -     　`, with **no** `﻿`). `splitlines` breaks on `\n \r \r\n \v \f \x1c \x1d \x1e \x85    ` and drops a trailing empty line. `rstrip('. ')` strips the characters `.` and space.
6. **`str.isdigit`** (`pyIsDigit`) is true for non-empty strings whose characters all have Numeric_Type Digit or Decimal (`/^[\p{Nd}²³¹⁰-⁹₀-₉①-⑨…]+$/u`). It is false for `""`. Used in `_parse_summary_line`.
7. **Dict ordering and integer-like keys.** JS plain objects put integer-like keys first. Use `Map` (or arrays of tuples) for any dict keyed by agent names, stage ids, branch indices or labels that is iterated or serialised:
   - `results`, `successful`, `failed` (Parallel/Scatter/DAG)
   - `pred_outputs`, `outputs` in `_merge`
   - `branch_outputs_from_trace` (int keys)
   - `step_stage`, `stage_first`
   - the `labels` passed to `ChoiceQuestion`
   - the `{name: content}` STRUCTURED merge

   `pyJsonDumps` must accept `Map` and keep insertion order.
8. **JSON output** (`pyJsonDumps(value, {indent?, ensureAscii=true, separators?, default?})`). Python `json.dumps` defaults to separators `", "` and `": "`, or `","` and `": "` when `indent` is set, and to `ensure_ascii=True` (non-ASCII escaped as `\uXXXX` with surrogate pairs). Floats print with `repr` (`1.0`, `1e-05`, `inf` raises). Non-serialisable values raise `TypeError` unless `default` is given. Used for:
   - Redis trace and run-state values
   - `MergeStrategy.STRUCTURED` (indent 2)
   - DAG `_merge` STRUCTURED (indent 2)
   - `_stringify_content` (`ensure_ascii=False, default=str`)

   Reading uses `JSON.parse`. Python and JS interoperate because both parse either form. Writing from JS through `pyJsonDumps` keeps the bytes identical, which hashing and diffing tools may rely on.
9. **`repr`** (`pyRepr`) of `str` and `list[str]`. It uses single quotes unless the string contains `'` and no `"`. It escapes `\\`, `\n`, `\r`, `\t` and non-printables. Lists render as `['a', 'b']`. Used in messages listed in §3.6.
10. **Floats in text** (`pyFloatStr`). The f-string `{0.1}` gives `0.1` but `{1.0}` gives `1.0` and `{1e-05}` gives `1e-05`. `%.3f` and `:.2f` map to `toFixed(n)`. `%s` of a float uses `str()`. `round(x,3)` (`pyRound`) is round-half-even on the binary value, and `Number(x.toFixed(3))` is acceptable. Note that timings only show in payloads.
11. **Sorting** (`sortCodepoint`). Python sorts strings by code point. JS default `sort()` compares UTF-16 units, which differ for astral characters. Used in `metrics().agents`, recorder `data_labels`, approval `tainted` and `run_data_labels`, and `sorted(VERDICT_MODES)`.
12. **Deep equality** (`pyDeepEqual`) for `diff_traces` (`!=` on `decision`/`output`/`kind`): dicts are order-insensitive, lists are order-sensitive, and `1 == 1.0 == True`. Python's `True == 1` is a corner case. Accept that JS `true !== 1`, and note it in a comment.
13. **Deep copy**: `copy.deepcopy` maps to `structuredClone`. Fall back to a JSON round-trip for objects with prototypes. Messages are plain dicts.
14. **Regex** (§3.11): Python `re` is Unicode-aware for `\w \d \b \s` in str patterns. JS needs the `u` flag and explicit classes.

### 3.2 Decision-trace step vocabulary (wire format; must match Python byte-for-byte in keys and values)

| Producer | kind | agent_name | decision | rationale | input | output | other |
|---|---|---|---|---|---|---|---|
| `record_llm_call` | `"llm_call"` | agent | caller's `decision` (default `None`) | – | – | `output` (default `""`) | tokens, latency; `messages_snapshot` only when `recorder.checkpoint` is true, else `None` |
| `record_reasoning` | `"reasoning"` | agent | `"think"` | thought | – | – | |
| `record_tool_call` | `"tool_call"` | agent | `"call {tool_name}"` | – | `{"tool": name, "args": args}` | output | `status`, `error`, latency |
| `record_handoff` | `"handoff"` | **from_agent** | `{"handoff_to": to, "return_to_parent": bool}` | reason (default `""`) | – | – | also appends `to_agent` to `trace.handoff_chain` **before** recording |
| `record_memory_write` | `"memory_write"` | agent | `"memory_write"` | – | – | facts | |
| `record_guardrail` | `"guardrail"` | agent | `{"scanner": s, "blocked": b, "modified": m}` | – | – | detail | `status = "error"` if blocked else `"ok"` |
| `record_workflow_step` | `"workflow_step"` | workflow_name | `{"stage": int, "label": str}` | – | – | – | `agent_stack` default None, so `[]` |
| Router `_route_and_run` | `"routing"` | router name | `{"route": target, "forced": bool}` | `"routed to {target}"` | input_text | – | `agent_stack=[router]`, `turn=0` |
| Planner `_record_plan_marker` | `"workflow_step"` | planner | `{"stage": 0, "label": "plan", "plan": [ …steps… ]}` | – | – | – | |
| Parallel merge | `"workflow_step"` (`{"stage": len(agents), "label": "merge"}`), then `"llm_call"` | parallel name | the LLM step's decision is `"merge"` | – | – | merged text | turn 0, `agent_stack=[name]` |
| Scatter gather | `"workflow_step"` (`{"stage": len(agents), "label": "gather"}`), then `"llm_call"` | scatter name | `{"merge_strategy": <value>}` | – | – | merged | turn 0 |
| `absorb` marker | `"workflow_step"` | orchestrator | `{"stage": i, "label": label}` | – | – | – | `agent_stack=[orchestrator]`. Labels: Parallel/Scatter use the agent name; Debate uses `"{pro} (round 0)"` and `"{con} (round 0)"` for debaters and the judge name for the judge |

Other invariants:
- Step ids are `"s{counter}"`. The counter is per recorder, starts at 1, and `absorb` keeps incrementing it.
- A branch recorder's `run_id` is `"{context.run_id}:b{index}"`, its `root_agent` is the parent's `root_agent`, its `user_query` is `""`, and its `checkpoint` comes from the parent.
- `absorb(steps, stage, label, orchestrator_name)`:
  1. Record a marker.
  2. For each step in order: assign a new id. Remap `parent_id` only when the parent was already seen in this absorb (`id_map`). Prepend `orchestrator_name` to `agent_stack` unless it is already present. Append the **same object** to the trace.
- `span_id` is stamped from `get_current_span_id()` at record time.
- `data_labels = sorted(data_labels) if data_labels else []`.
- `agent_stack = list(agent_stack) if agent_stack else []`.
- Stage indices:
  - Sequential, Supervised, Loop, Reflection: stage i = 0-based i.
  - Planner: stage 0 is the plan; stage i+1 is the step at `plan_steps[i]`.
  - Parallel and Scatter: branch i = stage i; merge/gather = `len(agents)`.
  - Debate: pro 0, con 1, judge `_NUM_ROUNDS*_NUM_DEBATERS` = 2.
- Lineage (`link_lineage`), applied only when the recorder exists: `trace.parent_run_id = parent.run_id`, `trace.forked_from_step = from_step`, `trace.edit = {"override": override, "stage": stage}`. Router passes `stage=0` and an `override` that has already been defaulted to `{}`.
- `segment_by_markers`:
  - When markers exist, a marker sets `cur = decision["stage"]` (only when the decision is a dict containing `"stage"`). The marker itself maps to `cur`. The first non-marker step of each stage becomes `stage_first[cur]` (setdefault).
  - When there are no markers: stage starts at -1 and increments on every change of `agent_name`. `stage_first[stage]` is the step at the change.
- `resumed_input`: `apply_override(snapshot or [], override)`, then the last `role=="user"` message's `str(content)` (`m.get("content", "")`). Falls back to the run query.
- `branch_outputs_from_trace`: for each non-marker step with a known stage and **truthy** output, `outputs[stage] = str(output)`. The last one wins.

### 3.3 DecisionTrace / DecisionStep JSON (schema_version 2)

`DecisionStep.to_dict()` keys in this exact order, which is the dataclass field order:
`step_id, kind, agent_name, turn, parent_id, agent_stack, input, decision, rationale, output, prompt_tokens, completion_tokens, total_tokens, latency_ms, status, error, span_id, started_at, messages_snapshot, data_labels`
- `kind` is the enum value string. `started_at` uses Python `datetime.isoformat()` of an aware UTC datetime: `YYYY-MM-DDTHH:MM:SS.ffffff+00:00`. The fraction is omitted when microseconds are 0.
- Defaults: `turn 0`, `parent_id null`, `agent_stack []`, `input/decision/rationale/output null`, token and latency fields `0`, `status "ok"`, `error null`, `span_id null`, `messages_snapshot null`, `data_labels []`.

`DecisionTrace.to_dict()` keys in this exact order:
`run_id, root_agent, schema_version, user_query, final_response, status, handoff_chain, created_at, completed_at, parent_run_id, forked_from_step, edit, steps, metrics`
- `completed_at` is the isoformat string or `null`. `status` defaults to `"success"`. `schema_version` defaults to `2`.
- `metrics` = `{"step_count", "turn_count" (max turn, default 0), "total_tokens" (sum), "total_latency_ms" (sum), "error_count" (status=="error"), "agents" (code-point-sorted unique non-empty agent names)}`.
- `to_dict(detail)` ignores `detail`. It always serialises in full.

`from_dict`:
- Deep-copy, drop `metrics`, pop `steps`.
- Parse `kind` with `StepKind(value)` (throws `ValueError` on an unknown kind).
- Parse `started_at`, `created_at` and `completed_at` with `datetime.fromisoformat` when they are strings.
- Construct with `cls(**data)`. **Unknown keys throw `TypeError`.** The TS port must throw too, so JS-written traces must never contain extra or camelCase keys.
- Missing keys take their defaults.

Datetime interop rules (`pyIsoformat` / `parsePyIsoformat`):
- Write: `YYYY-MM-DDTHH:MM:SS[.ffffff]+00:00`. JS has millisecond precision, so `ffffff = ms*1000` zero-padded to 6. Omit the fraction when ms is 0.
- Read: accept `Z`, `+HH:MM`, 0–6 fraction digits, and also date-only strings. Keep the parsed microseconds in a `micros` side property so a Python-written timestamp round-trips byte-exact through JS (`{date: Date, micros: number}` or a small `PyDateTime` class).
- Naive strings (no offset) are rare (Python only writes them if a caller passed a naive datetime). Treat them as UTC for `Date`, re-emit them **without** an offset, and keep a flag.

`DecisionTrace.redacted_copy(policy_name)`:
- marker = `redaction_marker(policy)` = `"[redacted by data-label policy 'NAME']"`, or `"[redacted by data-label policy]"` when the name is empty or None.
- `user_query` and `final_response` become the marker if truthy, else `""`.
- In each step, `input`, `output` and `rationale` become the marker if they are **not None**. `messages_snapshot` becomes None. `decision`, tokens, ids, `agent_stack` and `data_labels` are kept.
- The original is not mutated. It is a shallow `replace`: steps are new objects, and other lists are shared.

Redis (trace):
- Key `"{prefix}:{run_id}"`, default prefix `"orchestrator:trace"`.
- `SETEX key ttl json`. Default TTL `3600*24*14`. Through `get_trace_store()` the TTL is `decision_trace_ttl_days*24*3600`.
- Value is `json.dumps(trace.to_dict())` (default separators, ensure_ascii).
- Connection: `settings.session_redis_host/port`. The password is `password if password is not None else settings.session_redis_password`. `db=0` always. Connect and socket timeouts are 5s, and `decode_responses=True`.
- `get` returns None on a missing key and swallows only read errors. Parse errors propagate.
- `delete` returns `bool(DEL count)`.
- `save` errors are swallowed with the warning `"Failed to persist decision trace %s: %s"`. Read and delete errors log `"Failed to read decision trace %s: %s"` and `"Failed to delete decision trace %s: %s"`.

`get_trace_store()` (memoised once):
- `decision_trace_store == "memory"` returns `InMemoryTraceStore`.
- `"null"` returns `NullTraceStore`.
- Anything else tries `RedisTraceStore(ttl_seconds=days*86400)` and returns `NullTraceStore` on any exception.
- `trace_detail()` returns `TraceDetail(settings.decision_trace_detail)` (`"off"`/`"full"`).

`apply_override(messages, override)` (pure; input never mutated):
- Deep-copy. If `override` is falsy, return the copy.
- `"system"`: replace `msgs[0]` with `{"role":"system","content":text}` when the first message is a system message, else insert one at index 0.
- `"set_tool_result"`: `{tool_call_id, content}` sets `content` on **every** `role=="tool"` message with a matching `tool_call_id`.
- `"replace_last_user"`: the last user message's content.
- `"append"`: append the given dict as-is.
- Key presence is tested with `in`, so `{"system": None}` still applies with `content None`.

`diff_traces(a,b)` returns:
```
{
  "run_a", "run_b",
  "final_response": {"changed", "before", "after"},
  "metrics": {"before", "after"},
  "steps_changed": n,
  "step_diffs": [
    {"index", "kind": "added",   "after": view} |
    {"index", "kind": "removed", "before": view} |
    {"index", "kind": "changed", "before", "after"}
  ]
}
```
- `view` is `{"step_id", "kind": value, "decision", "output"}`.
- Steps are aligned by position. A step counts as changed when kind, decision or output differ.

### 3.4 Smart-layer wire shapes and rules

Routing payload (key order exact):
```
{"tier": "<value>", "routed_model", "execution_model",
 "timings_ms": {"classify": round(ms,3), "llm": round(ms,3)},
 "skipped_classifier": bool, "classifier_skip_reason": str, "tier_classifier": str,
 "cache_hit": false, "similarity": null, "done": bool}
```

`StreamYield` kinds:
- `"routing"` (partial: `done=false`, `llm=0.0`)
- `"content_delta"` (`text`) for each non-empty chunk
- after the fallback: one `"content_delta"` with the whole fallback content, if it is non-empty
- then `"routing"` (final, `done=true`), then `"done"` with the same final routing object (the same reference)

If the content is still empty after the fallback, the stream raises `RuntimeError("model_tier completion produced no assistant text")`.

`run_model_tier_turn` streams internally and joins the parts.
- If the stripped content is empty: warn `"model_tier stream produced no text; attempting non-stream fallback"`, then call `complete_non_stream(..., priority=tier_dispatch_priority(tier))`. Note that the **streaming call passes no priority**.
- If `ctx` is given, the LLM config is enriched with `_enrich_config_for_gateway`. The non-stream fallback is **not** enriched. Keep that.
- `ModelTierResult(content, routing)` leaves the usage fields None.

`ROUTER_SHADOW_MODE` (any non-empty env value) only logs `"ROUTER_SHADOW_MODE set: shadow dual-path is not implemented; running model_tier normally"`.

`classify_product_tier` order:
1. `forced_tier`: skip_reason `"forced_tier"`.
2. mode `"light_only"`: tier `fast`, reason `"light_only"`.
3. mode `"heavy_only"`: tier `balanced`, reason `"heavy_only"`.
4. If `tier_classifier_heuristic_shortcut` and the mode is not in `{"qwen","qwen_local"}`: when `heuristic_tier` returns a tier, reason `"heuristic_shortcut"`.
5. Otherwise the classifier LLM: user prompt `'User message:\n"""{user_text.strip()}"""\n\nJSON tier classification:'` with system `CLASSIFIER_SYSTEM_PROMPT`, `auto_session=False`, `json_mode=True`, temperature and max_tokens from `RouterConfig`. Then `parse_classifier_tier_strict`, reason `"classifier_llm"`. `classify_ms` is the elapsed time from function entry.

`_classifier_llm_config`:

| Mode | Model | api_base | api_key | Errors |
|---|---|---|---|---|
| `qwen` | `explicit \|\| LLM_ROUTE_ROUTER_MODEL \|\| "Qwen/Qwen3-4B-Instruct-2507:fastest"` | `tier_router_api_base \|\| LLM_ROUTE_ROUTER_API_BASE \|\| "https://router.huggingface.co/v1"` | first non-empty of stripped `tier_router_api_key`, `LLM_ROUTE_ROUTER_API_KEY`, `HF_API_KEY`, else None | raises if all three keys are empty |
| `qwen_local` | `explicit \|\| LLM_ROUTE_LOCAL_ROUTER_MODEL \|\| LLM_ROUTE_ROUTER_MODEL`, else error | `tier_local_router_api_base \|\| LLM_ROUTE_LOCAL_ROUTER_API_BASE \|\| None` (**never** `tier_router_api_base`) | stripped `tier_local_router_api_key` or the raw setting | raises if the base is empty |
| any other mode, including `gpt_4o_mini` | `explicit \|\| "gpt-4o-mini"` | not set (host stack) | not set | – |

`api_base` and `api_key` are applied with `model_copy(update=)` only when `api_base` is truthy. All string inputs are `(x or "").strip()`.

`heuristic_tier(text)`:
- `s = strip().lower()`. Empty returns `nano`.
- Any frontier key substring returns `frontier`.
- Then any specialist key returns `specialist`.
- `has_deep` = any deep word is a substring. `n = len(s.split())`.
- If `n <= 6 and len(s) < 80 and not has_deep`: return `nano` when `n <= 3 and len(s) < 40`, else `fast`.
- Otherwise return None.
- Keyword tuples must be ported verbatim and in order.

Classifier parse (`_coerce_classifier_tier_from_text`):
1. Strict JSON dict: `tier` through `parse_product_tier`, else `complexity` `simple` maps to `fast` and `complex` maps to `balanced`.
2. Regex `"tier"\s*:\s*"([^"]+)"` (i).
3. Regex `"complexity"\s*:\s*"([^"]+)"` (i).
4. First tier name in `PRODUCT_TIERS` order found as a whole word in the lowercased text.

`parse_classifier_json` falls back to `balanced`. The strict parser raises `TierClassifierError` (§3.6).

`resolve_model_for_tier`:
- explicit = `{nano: tier_nano_model, fast: tier_fast_model or tier_light_model, balanced: tier_balanced_model or tier_heavy_model, specialist: tier_specialist_model, frontier: tier_frontier_model}`, stripped.
- Otherwise use `DEFAULT_TIER_MODELS` = `{nano: "gpt-4o-mini", fast: "gpt-4o-mini", balanced: "gpt-4o", specialist: "gpt-4o", frontier: "gpt-4o-turbo"}`.
- `effective_completion_model` returns `tier_force_completion_model` when it is set (stripped), for every tier.

`tier_dispatch_priority` = `{nano:2, fast:4, balanced:5, specialist:8, frontier:10}`.

`temperature_for_tier`: specialist and frontier use `tier_heavy_temperature`, all others use `tier_light_temperature`.

`build_model_tier_messages`: system = `instructions.strip()` or `MODEL_TIER_DEFAULT_INSTRUCTIONS`; user = `user_text.strip()`.

`extract_last_user_text`:
- When the input is a string, return `strip()`.
- Otherwise scan `messages` if it is truthy, else `input_data`. Search in reverse for `role=="user"` and return `str(content or "").strip()`. Return `""` if none is found.

### 3.5 Handoff semantics

- `_find_turn_boundary(messages, n)`:
  - `n <= 0` returns `len(messages)`.
  - `user_indices` are the indices of `role=="user"` messages. When `len(user_indices) <= n`, return 0.
  - Otherwise return `user_indices[-n]`.
- `HistorySummarizer` defaults: `mode=HYBRID, recent_turns=3, max_length=4000, include_tool_calls=True, include_metadata=False` (the last is unused).
- `summarize` (empty list returns `[]`):

  | Mode | Result |
  |---|---|
  | FULL | deepcopy of all messages |
  | RECENT_N | deepcopy of `messages[boundary:]` |
  | SUMMARY | `_create_summary(all)` |
  | HYBRID | `boundary==0` gives a deepcopy of everything; otherwise `_create_summary(older) + deepcopy(recent)` |
  | unknown | deepcopy |

- `_create_summary`:
  - An empty list returns `[]`.
  - No LLM client: `[_text_summary]`.
  - Otherwise call `llm_client.chat` with messages `[ChatMessage(system, _SUMMARIZER_SYSTEM_INSTRUCTION), ChatMessage(user, prompt)]`, `config = LLMConfig(model=model) if model else None` and `auto_session=False`.
  - It returns `[{"role":"assistant","content": fence_untrusted(f"{start}\n{response.content}\n{end}", "handoff_summary")}]`.
  - On any exception: warn `"LLM summarization failed, using text summary: %s"` and return `[_text_summary]`.
- `_text_summary`:
  - Lines are `"For context, here is the conversation so far:"`, the start marker, then `f"{i}. {_format_and_fence(msg)}"` from 1, then the end marker. They are joined with `\n`.
  - If `cpLen > max_length`, cut to `cpSlice(0, max_length-3) + "..."`.
  - Then `fence_untrusted(content, "handoff_summary")`.
  - Returns `{"role":"assistant","content":…}`.
- `_format_and_fence`: role `tool` or `function` gives `fence_untrusted(line, "tool_result")`; other roles give `strip_hidden_chars(line)`.
- `format_message_for_summary`:
  - `role` defaults to `"unknown"`, `content` to `""`. The prefix is `role`, or `"{role} ({name})"` when `name` is truthy.
  - tool message: `"{prefix} [tool_call_id={id}]: {stringified}"`, or `"{prefix}: [tool result]"` when tool calls are excluded.
  - assistant with tool_calls (and tool calls included): `"{prefix}: {content} [called tools: a, b]"`, or without content `"{prefix}: [called tools: a, b]"`. A missing tool name is `"?"`.
  - otherwise `"{prefix}: {stringified}"`.
- `_stringify_content`: None gives `""`; a str is returned as is; anything else is `json.dumps(ensure_ascii=False, default=str)`, falling back to `str()` on TypeError/ValueError.
- `_build_summary_prompt`: exact text:
  ```
  Summarize the following conversation concisely, preserving key information, decisions, and any important context for continuing the conversation.

  CONVERSATION:
  {lines joined \n}

  SUMMARY:
  ```
- `summarize_conversation` is the sync variant, with `_text_summary` in place of the LLM. `default_history_mapper` returns `[HistorySummarizer(mode=SUMMARY)._text_summary(messages)]`.
- Markers default to `"<CONVERSATION HISTORY>"` and `"</CONVERSATION HISTORY>"`. They are process-global and changed with `set_history_markers` / `reset_history_markers`.
- `extract_nested_history`:
  - Content must be a str and contain the start marker. The end marker must be found (first occurrence) after the start (`end_idx <= start_idx` gives None).
  - Take the body between them and keep the stripped non-empty lines (`splitlines`).
  - Parse each line: if the text before the first `.` is all digits, strip the number and `.` and left-strip.
  - Partition on the first `:`. Without a separator, return None. An empty role returns None.
  - `_split_role_and_name`: when the text ends with `)` and contains `(`, the name is `rfind('(')+1 .. -1`, stripped. If the name is non-empty, return `(role or "assistant", name)`. Otherwise return `(role_text or "assistant", None)`.
  - The message is `{"role"}`, plus `name` when present, plus `content` when non-empty.
  - Returns None when nothing parsed.
- `flatten_nested_history`: extend with the extracted messages, or append a deepcopy.
- `HandoffManager.validate_handoff`:
  1. If `current_depth >= max_depth` (default 10), raise `HandoffDepthExceededError(current_depth, max_depth, agent_name)`.
  2. If `agent_stack is not None and to in agent_stack`, raise `HandoffCycleDetectedError(from_agent, to_agent, agent_stack)`.
  3. If `from_agent.get_handoff(to)` is None, raise `HandoffNotAllowedError(from_agent, to_agent, reason="Handoff not defined in agent configuration")`.

  Order matters.
- `prepare_handoff`:
  - The handoff config is `handoff_config or from_agent.get_handoff(to.name) or Handoff(target_agent=to.name, description="")`. `handoff_id = generate_handoff_id()`.
  - When `transfer_history` is set and messages is non-empty:
    - with `summarize_history`: `HistorySummarizer(mode=summarization_mode, recent_turns=recent_turns).summarize(messages, self._llm_client, from_agent.model)`. When the mode is not FULL, also set `history_summary = _text_summary(messages)["content"]` (a fenced string).
    - without it: a shallow copy.
  - metadata (order): `from_model`, `to_model`, `summarization_mode` (the value, or `"none"` when not summarising), `original_message_count`, `transferred_message_count`. With a run_context it adds `run_id`, `session_id`, `trace_id`, `handoff_depth = len(agent_stack)`.
  - Logs `"Prepared handoff: %s → %s"` with extra fields; `reason` goes through `log_content`.
- `build_handoff_messages`:
  1. Start with `{"role":"system","content":instructions}` when the target has instructions.
  2. Filter the history:
     - skip `system` messages
     - an assistant message with `tool_calls` is kept, together with all immediately following `tool` messages, only if the set of called tool names is a subset of the target's tool names (`get_tools_for_llm()` functions' `name`). Otherwise the group is dropped.
     - skip stray `tool` messages
     - skip assistant messages with falsy content
     - keep everything else
  3. Scaffolding: `"You are receiving a handoff from {from}."` plus `"\nsession_id: {session_id}"` when given. Fold it into the first system message as `f"{content or ''}\n\n{scaffolding}"` (new dict, not mutated), or insert a new system message at index 0.
  4. The untrusted block is `fence_untrusted("Reason: {reason}" + ("\nContext: {context}" if context) , "handoff_context")`. If the last message has role user, merge `f"{prev content or ''}\n\n{block}".lstrip()` into a **copy**. Otherwise append `{"role":"user","content":block}`.
- `create_handoff_event`:
  - data = `{handoff_id, from_agent, to_agent, reason, message_count=len(history)}`, then updated with `additional_data`.
  - `agent_name` is from_agent for `HANDOFF_START` and to_agent otherwise.
  - `trace_id = handoff_data.metadata.get("trace_id")`.
- `should_return_to_parent` = `handoff.return_to_parent and len(agent_stack) > 1`.
- `trace_handoff`:
  - Returns early if the provider manager is disabled.
  - `trace_id = get_current_trace_id() or run_context.trace_id`. With none, log at debug and return.
  - `event_data` = `{handoff_id, from_agent, to_agent, reason, context, message_count, timestamp=pyIsoformat(now UTC)}`, plus `success`, `returned_to_parent` and `error` (if truthy) when a result is given.
  - Name: `"handoff.{from}→{to}"` (U+2192) for `start`, `"handoff.complete.{to}"` for `end`, else `"handoff.{event_type}"`.
  - `level = "DEFAULT"` if there is no result or the result succeeded, else `"ERROR"`.
  - Any exception logs `"Failed to trace handoff: %s"`.

### 3.6 Error types and exact messages

| Where | Error (TS `name`) | Message / fields |
|---|---|---|
| all orchestrators `__post_init__` | `AgentConfigurationError` | `"Agent name is required"`; `"SequentialAgent requires at least one agent"`; `"ParallelAgent requires at least one agent"`; `"ScatterAgent requires at least one agent"`; `"SupervisedSequentialAgent requires at least one agent"`; `"LoopAgent requires an agent to execute"`; `"ReflectionAgent requires an inner agent to execute"`; `"DebateAgent requires pro_agent, con_agent, and judge_agent"`; `"PlannerAgent requires either 'agent' (single-agent mode) or 'agents' (agent-pool mode)"`; `"PlannerAgent accepts either 'agent' or 'agents', not both"`; DAG: `"DAGAgent name is required"`, and at execute `"DAGAgent '{name}' has no stages"` |
| `create_planner_agent` | `ValueError` (TS: `ValueError` class extends Error) | `"create_planner_agent requires either 'agent' (single-agent mode) or 'agents' (agent-pool mode)"`; `"create_planner_agent accepts either 'agent' or 'agents', not both"` |
| DAG `add_stage` | `ValueError` | `"DAGAgent '{name}': stage '{id}' already registered"`; `"DAGAgent '{name}': stage '{id}' depends on '{dep}' which has not been registered yet"` |
| DAG | `DAGCycleError` (extends `DAGError` extends `WorkflowError`) | `"Cycle detected in DAG: a → b → a"` (joined with `" → "`, U+2192), `.cycle_path` = `path[cycle_start:] + [dep]` |
| DAG | `DAGStageError` | `"Stage '{id}' failed: {cause}"`, `original_error=cause`, `.stage_id`, `.context["failed_agent"] = id` |
| every `resume_from` | `ValueError` | `"resume_from: step '{id}' not found in trace"`; Parallel `"resume_from: branch index {i} out of range"`; Debate `"resume_from: stage {i} is out of range for debate (0..{judge_stage})"`; Planner `"resume_from: cannot resume a mid-plan step — the parent trace has no recoverable plan (recorded before plan embedding existed). Fork from the plan (stage 0) to re-plan and re-execute instead."` (em dash U+2014) |
| Sequential / Supervised | `SequentialWorkflowError` | `"Step {n} ({agent}) failed: {e}"` with `failed_agent, step, run_id, original_error`; Supervised: `"Step {n} ({agent}) produced no valid output"` (no original_error) |
| Parallel | `ParallelWorkflowError` | `"Parallel execution failed: {e}"` (run_id, original_error); `"Some agents failed: {pyRepr(list)}"` (failed_agents, run_id); `"All agents failed"` |
| Scatter | `ParallelWorkflowError` | `"Scatter execution failed: {e}"`; `"Some branches failed: {pyRepr(list)}"`; `"All branches failed"` |
| Loop | `LoopWorkflowError` | `"Iteration {i} failed: {e}"` (iteration, run_id, original_error). Any exception inside an iteration, including `TerminationType` check errors and the `RuntimeError(response.error or response.content or "iteration failed")` raised for ERROR responses, is wrapped |
| Supervised / Planner ERROR responses | internal `RuntimeError` | `response.error or response.content or "step failed"` |
| Planner | `PlannerWorkflowError` | `"Step {sid} references unknown agent '{name}'. Declare it in the agents list or disable strict_agent_pool."` (failed_agent, step=i+1, run_id); `"Step {sid} ({agent}) failed: {e}"` (failed_agent, step, run_id; chained `from e` but **no** `original_error` kwarg) |
| Router | `NoRouteFoundError(available_routes=[…])`; `AgentNotFoundError(target, msg)` | msg: `"RouterAgent '{name}' selected '{target}' but it isn't registered with the runner. Register it via runner.register_agent(...) or the agent_registry kwarg. Available routes: {pyRepr(list)}"` |
| quality gate | `ValueError` | `"verdict_mode must be one of ['llm', 'system_one_classifier'], got {pyRepr(mode)}"`; `"system_one_pass_threshold must be in (0, 1], got {pyFloatStr(t)}"` |
| approval | `TypeError` | `"{name} must be a collection of patterns, not a string"` (checks `auto_approve_tools` first, then `no_auto_approve_with_labels`) |
| approval | `ValueError` | `"auto_approve_below must be in (0, 1), got {pyFloatStr(v)}"` (checked **after** the type check, **before** `require_backend`) |
| smart layer | `TierClassifierError` | `"tier_classifier=qwen_local requires tier_classifier_llm_model, LLM_ROUTE_LOCAL_ROUTER_MODEL (e.g. mlx-community/Qwen2.5-3B-Instruct-4bit), or LLM_ROUTE_ROUTER_MODEL."`; `"tier_classifier=qwen requires HF_API_KEY, tier_router_api_key, or LLM_ROUTE_ROUTER_API_KEY (OpenAI is not used for this classifier call)."`; `"tier_classifier=qwen_local requires tier_local_router_api_base or LLM_ROUTE_LOCAL_ROUTER_API_BASE (local OpenAI-compatible classifier URL only; remote HF URL belongs in tier_router_api_base for mode=qwen)."`; `"Tier classifier returned empty content"`; `"Tier classifier output did not contain a valid tier (snippet): {pyRepr(s[:400])}"` |
| model_tier | `RuntimeError` | `"model_tier completion produced no assistant text"` |
| handoff | see §3.5 | |
| persistence | `RunStatePersistenceError` | `"Failed to save run state: {e}"`, `run_id`, `original_error`; `RunStateNotFoundError(run_id)` |
| trace | `ValueError` from `StepKind(x)` / `TraceDetail(x)`; `TypeError` from unknown from_dict keys | message text should follow Python (`"'x' is not a valid StepKind"`) |

User-visible "reason" strings (approval; tests assert them):
- `"System One is disabled (SYSTEM_ONE_DISABLED); no human reviewer is configured."` when there is no reviewer. The pattern is `f"{why}; no human reviewer is configured."`.
- `"'{tool}' is not in auto_approve_tools"`.
- `"The run carries data label(s) {pyRepr(tainted)}, which rule out auto-approval (no_auto_approve_with_labels)"`.
- `"The risk classifier could not answer ({ErrName})"`.
- Approve: `reviewer = "system_one:{backend}:{model}"`, `reason = "P(risky)={p:.2f} < {pyFloatStr(threshold)} ({source})"`.
- Escalate: `"Classified risky: P(risky)={p:.2f} >= {threshold} ({source})"`.

Supervised fixed feedback strings: `"The output was empty."` (score 0.0), `"no supervisor LLM is available"`, `"the supervisor reply had no readable SCORE"`, `"the supervisor call failed ({ErrName})"`, default `"No feedback provided"`.

Sentinel content strings:
- `"No agents executed"` (status ERROR)
- `"All parallel agents failed"`, `"All scatter branches failed"`, `"All DAG stages failed"` (status ERROR, error = `"; ".join(f"{k}: {v}")`)
- `"No iterations completed"`
- `"Previous step failed: {e}. Please handle this gracefully."`
- `"Previous step produced no output. Please handle gracefully."`
- `"[Pro argument unavailable: {e}]"`, `"[Con argument unavailable: {e}]"`
- `"Judge synthesis unavailable ({e}).\n\nPro argument:\n{pro}\n\nCon argument:\n{con}"`

### 3.7 Workflow control-flow invariants (per orchestrator)

**Common rules**

- `execute` is wrapped by `publish_active_policy`. The TS `execute` function object must carry `publishesActivePolicy === true` (a test iterates every workflow class).
- `created = runner.ensure_recorder(ctx, self.name, input_text)` runs first, and then `context.suppress_session_log = True`.
- `persist_decision_trace` is called only when `created` is true. Python does this before setting `result.run_id` in some agents (Debate) and after it in others. Mirror each file.
- `save_turn(session_id, user_message=input_text, assistant_message=…, agent=self.memory_agent)` guards, per orchestrator:

  | Orchestrator | Condition |
  |---|---|
  | Sequential | `session_id and all_responses` |
  | Parallel | `session_id` |
  | DAG | `session_id` |
  | Loop | `session_id and result.turn_count and status==SUCCESS` |
  | Reflection | `session_id and status==SUCCESS` |
  | Supervised | `session_id and turn_count and SUCCESS` |
  | Scatter | `session_id` |
  | Debate | `session_id` |
  | Planner | `session_id and turn_count and SUCCESS` |

  `resume_from` never calls `save_turn`.

**Sequential**

1. For each stage i, record a workflow-step marker (`label=agent.name`).
2. Set `pipeline_context` = `"Prior pipeline steps in this request:\n" + "\n".join(history[:-1])`, only when that background is non-empty, `pass_full_history` is false and metadata is not None.
3. Run the stage. On success, append `"{name}: {content[:max_chars]}"` to the history (`pipeline_context_max_chars`; None means no truncation).
4. Next input:
   - with `pass_full_history`: `"\n\n".join(["Original request: {input}", "Step {j+1} ({agents[j].name}): {content}"…])`. Note: indexes into `self.agents[j]` by the **response index**, which is wrong after a failed step under CONTINUE_ON_ERROR. Keep it.
   - otherwise: `content or ""`.
5. Failure:
   - FAIL_FAST raises.
   - otherwise the next input is the failure string and the failed response is not appended.
6. Result: the last response's content and structured_output, status SUCCESS, summed usage, summed turn_count, `agents_used` and the last response's messages.
7. `finally` pops `pipeline_context`.
8. Spans:
   - `workflow.sequential.{name}`: input `{input_preview: input[:500] or None, agent_count, agents}`, metadata `{workflow_type:"sequential", pass_full_history, fail_strategy}`.
   - step span `workflow.sequential.step.{n}`: input `{step, agent_name, input_preview[:300]}`, metadata `{total_steps}`.
   - Outputs as in the source.
9. `resume_from`: `stage_idx = min(found, len(agents)-1)`. Input from `resumed_input`. A tail `SequentialAgent(name, agents[stage_idx:], sequential_config)` executes with the same context; its `ensure_recorder` returns False because one already exists. Set `result.run_id = ctx.run_id`.

**Parallel**

1. Branch contexts come from `branch_recorder_context(ctx, index=i)`.
2. Timeout is `parallel_config.timeout` (None means none).
3. Results are keyed by agent name in agent order:
   - done → the value, or the exception object
   - not done → `TimeoutError("Task timed out")`
4. Absorb **every** branch recorder (including failed ones) in agent order, at stage i with `label=agent.name`.
5. Failure strategy:
   - REQUIRE_ALL: raise if anything failed.
   - FAIL_FAST: raise only when nothing succeeded.
   - CONTINUE_ON_ERROR: the merge proceeds.
6. Merge strategies:
   - FIRST_SUCCESS: the first successful entry in agent order (`.content`, which may be None).
   - CONCATENATE: `"## {name}\n{content}"` joined by `"\n\n"`.
   - STRUCTURED: `json.dumps({name: content}, indent=2)`.
   - LLM_SUMMARIZE:
     - Client is the argument, else `get_container().llm_client` (not wrapped in try).
     - `outputs` = `"### {name}\n{content}"` joined by `"\n\n"`.
     - The prompt is `summary_prompt` appended as `f"{outputs}\n\n{summary_prompt}"`, else the fixed template (exact text in source lines 396–404).
     - Config is `LLMConfig(model=summary_model or self.model, temperature=summary_temperature)`, **without** `auto_session=False`.
     - On failure, warn and fall back to concatenation.
   - unknown: concatenation.
7. Merge marker and LLM step recorded (§3.2).
8. `result.run_id` is set.
9. `resume_from`:
   - The stage must be within `[0, len)`.
   - Only that branch re-runs; its recorder is absorbed at `stage_idx`.
   - Siblings come from `branch_outputs_from_trace`, and `siblings[stage_idx]` is set to `rerun.content or ""`.
   - The merge map is built in agent order, skipping indices without outputs.
   - `_merge_results(map, branch_input, None)`. The merge input is **branch_input**, not the user query.
   - **No merge marker is recorded on resume.**

**DAG**

1. `_validate_no_cycles` runs before execution. `add_stage` already forbids forward references, so a cycle is only possible by mutating `_stages`. Keep the DFS.
2. Every stage starts immediately and waits on its deps in order. If the abort event is set after any wait, it returns without a result.
3. Stage input:
   - no deps → the original input
   - otherwise `_merge({dep: content or "" if success else ""})`, where `_merge` is: empty gives `""`; one entry gives its value; STRUCTURED gives `json.dumps(indent=2)`; otherwise `"## {sid}\n{text}"` joined by `"\n\n"`.
4. Each stage runs inside span `workflow.dag.stage.{id}`. The event is always set in `finally`.
5. FAIL_FAST:
   - After everything settles, raise `DAGStageError` for the first Exception in results order.
   - Errors in the stage run set abort.
6. Terminal stages are those that are not in any `depends_on` and that succeeded. One terminal gives its content; otherwise `_merge` over the terminals.
7. The outer span is `workflow.dag.{name}` with `stages` = the list of ids.
8. **The DAG has no decision-trace ownership and no `resume_from`.**

**Loop**

1. `_orig_hist = agent.config.session_history_turns` is restored in `finally`.
2. Iterations run while `iteration < max_iterations`:
   - `iteration += 1`
   - record the marker `stage=iteration-1`
   - run; an ERROR status raises
   - append the response
   - after the first executed iteration (`iteration == start+1`), set `session_history_turns = 0`
   - `iteration_history` entries are `{"iteration", "input": input[:500], "output": content[:500]}`
   - check termination
   - next input is `_build_next_input` (exact template, lines 497–502)
3. `else` branch: log a warning that the max was reached.
4. Result:
   - `turn_count = iteration`, which is the **final iteration number** and not the number of responses
   - status SUCCESS if any response exists, else ERROR
   - `structured_output` and `messages` come from the last response
5. Termination types:
   - SYSTEM_ONE_CLASSIFIER: when disabled, fall back to the LLM check. Otherwise classify `{"task": original or "", "latest_output": content or ""}` with the fixed question (lines 409–416); on `SystemOneError`, fall back to the LLM check.
   - LLM_DECISION:
     - Client is the argument, else the container.
     - `history_text` is `"Iteration {i}: {output[:200]}..."` for the last 3 entries.
     - The prompt is the exact template, lines 457–465. **It uses `response.content[:500]` with no None-guard: a None content raises TypeError, which is caught and returns False.**
     - Config is `model = agent.model`, `temperature = decision_temperature`, `max_tokens = default_llm_max_tokens` if `decision_max_tokens` is None.
     - The reply is stripped with `^[\s>*_#`\-]+` and then matched against `^COMPLETE\b` (case-insensitive). Any exception returns False.
   - TOOL_CALL: true when any tool_call's function name equals `tool_name`.
   - OUTPUT_MATCH: `re.search(pattern, content or "")`. The pattern is Python regex syntax.
   - CUSTOM: `condition(content, history)`.
6. `resume_from`:
   - `stage_idx = clamp(found, 0, max_iterations-1)`.
   - `_drive(start_iteration=stage_idx, original_input=parent.user_query, llm_client=None)`.
   - There is no `save_turn`.

**Reflection**

1. Same history-restore pattern as Loop.
2. `llm_client` falls back to the container client (not wrapped in try).
3. Attempts run `start..max_reflections` inclusive, with marker `stage=attempt`.
4. An ERROR response returns an ERROR AgentResponse immediately, with the content, error, usage so far and turn_count.
5. After the first executed attempt, history turns are set to 0.
6. On the last attempt, break without critique.
7. `system_one_classifier`: `system_one_approves(seam="ReflectionAgent '{name}'", request=original, draft, backend, threshold, review_criteria = critique_prompt unless it equals DEFAULT_CRITIQUE_PROMPT)`. A non-None result breaks.
8. `_critique`:
   - Messages are `[user "The request:\n{request}"]` (only when the request is truthy), then `[user response_content]`, then `[user critique_prompt]`.
   - The model is `reflection_model or agent.model`.
   - Temperature is `reflection_temperature`, else the agent's temperature (may be None), else `settings.default_llm_temperature`.
   - `max_tokens` is `default_llm_max_tokens` when `reflection_max_tokens` is None. `auto_session=False`.
   - An empty or failed reply gives verdict None and breaks (unverified).
   - Pass check: `^[\s>*_#`\-]+` stripped, then `^PASS(?:ED)?\b` (case-insensitive).
   - Otherwise the next input is `f"{original}\n\nPrevious attempt:\n{content}\n\nFeedback: {verdict}"`.
9. The result is always SUCCESS, with the last response's content, structured_output and turn_count. Usage includes the critique usage.
10. `resume_from`: clamp to `[0, max_reflections]`.
11. `generate_critique_prompt`:
    - Exact prompt (lines 527–534).
    - Config: `model or default_llm_model`, `max_tokens` default, temperature via `with_overrides` only when not None, `auto_session=False`.
    - On failure, return `ReflectionConfig().critique_prompt` (the default).

**Supervised**

- Stage loop: `range(start_stage, len)`. `best_score` starts at `0.0`.
- `pipeline_context` uses the **full** history, not `[:-1]`, whenever the history is non-empty and `pass_full_history` is false. Note that metadata is assumed non-None here.
- Attempts run `0..max_retries`:
  1. Run; an ERROR response raises.
  2. Add usage.
  3. Optional System One gate with request = `current_input` (not the original). A non-None result accepts and breaks.
  4. Score:
     - The prompt is the exact template, lines 573–585, with `original_input[:400]` and `output[:800]`.
     - LLM config: `supervisor_model or self.model`, `supervisor_temperature` (default 0.1), `max_tokens = _max_tokens(supervisor_max_tokens)`, `auto_session=False`.
     - Parse: for each line, the first `SCORE` match (clamped 0..1) wins; `FEEDBACK` matches only when that line did not just set the score (elif), and the last FEEDBACK wins.
  5. A None score accepts the output as unscored and breaks.
  6. When `score > best`, update best. When `score >= threshold`, break.
  7. Otherwise, when attempts remain, the retry input is the exact template, lines 391–396. Otherwise log that retries are exhausted.
  8. Exceptions:
     - FAIL_FAST raises.
     - otherwise `current_input` becomes the failure string and the attempt loop breaks.
- With no best response:
  - FAIL_FAST raises "produced no valid output".
  - otherwise `current_input` becomes the no-output string, and the loop continues to the next stage without recording the stage in the history.
- The full-history input uses `start_stage + j` indexing.
- The result is SUCCESS, with turn_count summed.
- `finally` pops `pipeline_context` (an unguarded `context.metadata.pop`).
- `SupervisedConfig` defaults: `quality_threshold 0.7`, `max_retries 2`, `supervisor_model None`, `supervisor_temperature 0.1`, `supervisor_max_tokens None`, `pass_full_history False`, `fail_strategy FAIL_FAST`, `pipeline_context_max_chars 300`, `verdict_mode "llm"`, `system_one_backend None`, `system_one_pass_threshold 0.9`. `__post_init__` validates the gate.
- The constructor checks `require_backend` when the verdict mode is `system_one_classifier`.

**Scatter**

1. `llm_client` defaults to `_get_llm()`, which returns None on container failure.
2. Slices:
   - Explicit `input_slices` are padded with `input_text` up to n and truncated to n.
   - No LLM gives `[input]*n`.
   - Otherwise `_llm_split`:
     - prompt is the exact text, lines 452–461
     - config `split_model or default_llm_model`, `split_temperature` (0.2), `max_tokens=1200`, `auto_session=False`
     - strip, remove a code fence (`split("```")[1]`, drop a leading `json`, strip), then `json.loads`
     - it must be a list of length n, else raise and fall back to `[input]*n`
     - elements are not type-checked
3. Span `add_metadata("slices_preview", [s[:100] …])`.
4. `_scatter`: results are inspected in agent order. A failure stores `str(e)`; a branch still pending at the timeout stores `"Timed out"`. Each branch is absorbed right after it is inspected.
5. `_gather`: merge, then record the marker and LLM step (§3.2).
6. Merge:
   - FIRST_SUCCESS: `content or ""`.
   - CONCATENATE and STRUCTURED: as in Parallel.
   - LLM:
     - The client is resolved from the container inside a try. With none, concatenate.
     - The prompt is `summary_prompt` appended, else the exact template (lines 549–554).
     - `LLMConfig(model=summary_model or self.model, temperature=summary_temperature (0.3))`, `auto_session=False`.
     - The fallback is concatenation.
7. `ScatterConfig` defaults: `merge LLM_SUMMARIZE`, `fail CONTINUE_ON_ERROR`, `timeout 300`, `split_model/summary_model/summary_prompt None`, `split_temperature 0.2`, `summary_temperature 0.3`. `to_dict` keys are in this order.
8. `resume_from`:
   - The cached outputs map is built in agent order.
   - `stage_idx < n` re-runs that branch (with its absorb) and replaces its entry.
   - `stage_idx >= n` (the gather stage) re-merges only.
   - It always re-gathers with `parent.user_query` and records the gather marker.

**Debate**

1. Pro and con run with `branch_recorder_context` indices 0 and 1, through `Promise.allSettled`.
2. Failed sides produce the "unavailable" strings.
3. Absorb pro, then con, with labels `"{name} (round 0)"`.
4. Excerpts:
   - With `summarise_arguments`, `needs = limit is None or len > limit`.
     - If neither side needs it, log and fall through to truncation.
     - Else, with an LLM, run `_maybe_summarise` for both concurrently and return immediately (no truncation after summarising).
     - Else warn and fall through.
   - Truncation (`limit` not None): `content[:limit] + ("…" if len > limit)`. Log only when something was cut.
   - `limit` None: the full content.
5. `_summarise_side`:
   - The prompt is the exact text, lines 621–627.
   - `LLMConfig(model=summarise_model or self.model, temperature=summarise_temperature (0.1), max_tokens=1000)`, `auto_session=False`.
   - Returns `response.content or content`. On error, returns the original content.
6. Judge:
   - The input is the exact template (lines 365–372). The judge runs in branch index 2 and is absorbed at stage 2 with the judge's name as label.
   - On failure, the synthesis is the fallback string.
7. `context.metadata["debate_pro"/"debate_con"]` is set.
8. The result has `turn_count=3` and `agents_used=[pro, con, judge]`.
9. Debate spans:
   - `workflow.debate.{name}`, input `{topic_preview: input[:400]}`, metadata `{workflow_type, pro_agent, con_agent, judge_agent}`
   - `add_metadata("pro_preview"/"con_preview", [:200])`
   - output `{success, synthesis_length, total_tokens}`
10. `create_debate_agent`:
    - Sub-agent names are `"{name}-pro"`, `"-con"` and `"-judge"`.
    - Instructions are `f"{topic}\n\n"` (if topic) + stance.
    - The default judge instructions are verbatim (lines 739–744).
    - All three share `AgentConfig(log_to_session=False)` and `AgentMemoryConfig(search_memories=False, store_memories=False)` instances.
    - `memory_agent` stays None (a docstring says "defaults to judge" but the code does not set it; keep the code behaviour).
11. `resume_from`:
    - stage < 2 re-runs both debaters with `new_input` and then the judge (the judge input is built from `new_input`).
    - stage == 2 re-runs only the judge, with `resumed_input` from the judge stage's checkpoint applied **as the full judge input**. pro and con come from cached outputs 0 and 1.

**Planner**

1. `llm_client = get_container().llm_client`, taken unconditionally in `execute`.
2. Plan generation:
   - The prompt is the single or pool template, exact lines 575–612. The pool catalog line is `"- {name}: {description or (instructions[:100] + '...' if len(instructions) > 100 else instructions)}"`.
   - Config: `planning_model or self.model`, `planning_temperature`, `max_tokens=2000`, `auto_session=False`.
   - Any failure returns `([], TokenUsage())`.
3. `_parse_steps`:
   - A fenced `{…}` block takes precedence; otherwise use the first balanced brace span.
   - `json.loads`, then `data.get("steps", [])`. Any exception returns `[]`.
4. The marker is recorded.
5. `_drive`:
   - `i = start_stage-1`, `executed = 0`.
   - The loop runs while `i < len(plan) and executed < max_steps`.
   - `instruction = step.get("instruction","")`, `step_id = step.get("step_id", str(i+1))`.
   - Agent resolution:
     - pool mode with an unknown agent: under strict mode set the span error and raise; otherwise warn, `i+=1`, `continue` (**does not count toward `max_steps`**, and no marker is recorded).
   - Record the marker at stage i+1.
   - Input:
     - last step (`i == len-1`) with more than 1 prior output: `"{instruction}\n\nAll previous step outputs:\n{history}"`, where history is `"\n\n".join("[Step {sid} output]\n{out}")`, or just the history when the instruction is empty.
     - otherwise `"{instruction}\n\nInput:\n{current}"`, or just the current input.
   - `pipeline_context`:
     - non-last step: `history[:-1]` when non-empty, set (not cleared when empty).
     - last step: pop.
   - Success:
     - `current_input = content or current_input`
     - `step_outputs` gets `{step_id, output}`; the history entry is `"{agent_name}: {current[:300]}"`
     - with replanning enabled and steps remaining: `_maybe_replan` (exact prompt lines 663–671, `max_tokens=1500`). A reply starting with `CONTINUE` (case-insensitive) keeps the plan; otherwise parse, and a non-empty result replaces the remaining steps.
     - `i+=1`, `executed+=1`.
   - Failure:
     - append the completed entry with `success=False` and `output=str(e)`
     - with `replan_on_failure` (default True in the factory; check the `PlanningConfig` default in group 01): `_replan_on_failure` (exact prompt lines 726–735, `"  ✅ "` checkmark, `"  (none)"`). A non-empty plan replaces from i and `continue`s without incrementing.
     - otherwise FAIL_FAST raises. Else `i+=1`, `executed+=1`.
6. Result:
   - content = the final `current_input`, status SUCCESS, `turn_count=len(completed)`
   - `agents_used` = `step.get("agent_name", agent.name if single else "")` for each successful entry
7. `resume_from`:
   - Stage 0 means re-plan: `new_goal = resumed_input(...) or user_query`, `ensure_recorder(ctx, name, new_goal)` (note: **new_goal**, not user_query), lineage stage 0, then `self.execute(new_goal, …)` and persist.
   - Stage ≥ 1 needs the plan recovered from the stage-0 marker (`decision.plan` must be a list), else `ValueError`.
     - `stage_idx = clamp(found, 1, len(plan))`.
     - When created, record lineage and re-record the plan marker.
     - The span carries metadata `resumed: True`.
     - `_drive(start_stage=stage_idx, goal=user_query, llm_client=None)`. Replanning with a None client fails inside try and returns `(None, TokenUsage())`. Keep that.

**Router**

1. `__post_init__`:
   - `super().__post_init__()` (BaseAgent validation).
   - With `system_one_classifier`, check `require_backend`.
   - With `model_tier`, set instructions to the default when they are blank.
   - Otherwise, when instructions are falsy, use `_build_routing_instructions()` (exact template, lines 129–140).
2. `route()`:
   - `model_tier` with `smart_layer_enabled=False` warns and becomes `llm`.
   - `system_one_classifier` with the kill switch set becomes `llm` and is marked `killed`.
   - The span is `"router.route"`, input `{input_preview[:200], strategy}`, metadata `{router_name, available_routes, fallback_agent}`.
   - `model_tier`: output `{selected_route: None, method: "model_tier_runner"}` and return None. The runner handles model_tier before calling execute.
   - `custom_router` runs first (if it returns truthy): method `"custom_router"`.
   - `rule_based`, `llm` (when killed, output adds `decided_by: "legacy"`), `system_one_classifier`, `hybrid` (rule, else llm, with methods `"hybrid_rule"` and `"hybrid_llm"`).
   - Otherwise `{selected_route: None, method: "none"}`.
   - `_stamp_priority` runs after each selection: `context.priority = route.dispatch_priority`, when the context and route exist.
3. `_rule_based_route`:
   - Routes are sorted by priority, descending and stable.
   - A callable condition is called with the original text.
   - A str condition is a lowercase substring test.
   - Otherwise any word-character keyword longer than 3 characters from the lowercased description that is a substring of the lowercased input.
4. `_llm_route`:
   - The prompt is the exact template, lines 505–513. Routes are joined with `chr(10)`.
   - Config: `routing_model or self.model`, `routing_temperature`, `max_tokens` default when None, `auto_session=False`.
   - The result is `strip().lower()`. Empty gives None.
   - `named` = routes whose lowercased name appears as a whole name (`(?<![\w-])name(?![\w-])`). Drop any name that appears inside another named route's name.
   - `said_none` = the word `none` appears as a whole name.
   - Exactly one named route and not `said_none` returns that route. No named route and `said_none` returns None. Anything else warns and returns None.
   - Exceptions return None.
5. `_system_one_route`:
   - labels = `{route.agent_name: "This request is about {(description or name).rstrip('. ')}."}` plus `setdefault("none", "This request is about something else.")`.
   - `ChoiceQuestion(instructions="Which agent should handle this request?", labels)`.
   - On `SystemOneError`, return None with output `{method, selected_route: None, decided_by: "fallback", error: ErrName}`.
   - A `"none"` label gives None.
   - With a min confidence set and a selected route: a None confidence warns and gives low confidence; `conf < floor` also gives low confidence. Low confidence gives None.
   - Output: `{method, selected_route, decided_by: "system_one", backend, model, confidence, low_confidence, probabilities}`.
6. `_route_and_run`:
   - `forced_route or await route(...)`.
   - A falsy result or `"none"` uses the fallback, else raises `NoRouteFoundError`.
   - Record the ROUTING step.
   - `runner.get_agent(target)` when the method exists. A missing agent raises `AgentNotFoundError`.
   - Run the target with the same input and context.
   - `chain = list(resp.agents_used or [target])`, with the router name prepended when it is absent.
   - The returned AgentResponse copies content, structured_output, `status or SUCCESS`, usage, turn_count, messages and run_artifacts.
7. `execute`:
   - `created` is computed only if the context is not None and the runner has `ensure_recorder`.
   - When created, set `run_id` and persist.
8. `resume_from`:
   - `override = override or {}`.
   - Input is `override.get("replace_last_user") or user_query`; the forced route is `override.get("route")`.
   - Lineage stage 0.
   - `run_id` is always set.
9. `create_router_agent`: `model = model or default_llm_model`, `RouterConfig(routing_strategy=strategy)`, default strategy `"hybrid"`.
10. `add_route` replaces an entry with the same name by appending at the end. `remove_route` returns a bool.

### 3.8 Settings / env vars read by this group (names exact; defaults from `config.py`)

| Setting (env) | Default | Read by |
|---|---|---|
| `decision_trace_enabled` (`DECISION_TRACE_ENABLED`) | `False` | `trace/config.is_trace_enabled` |
| `decision_trace_detail` (`DECISION_TRACE_DETAIL`) | `"full"` (`"off"`/`"full"`) | `trace_detail()` |
| `decision_trace_store` (`DECISION_TRACE_STORE`) | `"redis"` (`"redis"`/`"memory"`/`"null"`) | `get_trace_store()` |
| `decision_trace_ttl_days` (`DECISION_TRACE_TTL_DAYS`) | `14` | `get_trace_store()` |
| `decision_trace_checkpoint` (`DECISION_TRACE_CHECKPOINT`) | `False` | `checkpoint_enabled()` |
| `session_redis_host` / `_port` / `_password` / `_db` (`SESSION_REDIS_*`) | `localhost` / `6380` / `None` / `0` | RedisTraceStore (db forced 0), RunStateManager |
| `default_llm_model` (`DEFAULT_LLM_MODEL`) | `"gpt-4o-mini"` | router factory, loop/reflection/scatter/planner/debate fallbacks, smart layer |
| `default_llm_max_tokens` | `4096` | loop / reflection / router / supervised / generate_critique_prompt |
| `default_llm_temperature` | `0.7` | reflection critique fallback |
| `smart_layer_enabled` (`SMART_LAYER_ENABLED`) | `True` | router `route()` |
| `llm_route_router_model`, `llm_route_local_router_model`, `llm_route_router_api_base`, `llm_route_router_api_key`, `llm_route_local_router_api_base`, `llm_route_local_router_api_key` (`LLM_ROUTE_*`) | `None` | classifier |
| `hf_api_key` (`HF_API_KEY`) | `None` | classifier |
| `system_one_disabled` (`SYSTEM_ONE_DISABLED`) via `system_one_disabled()` | `False`, read live | loop, router, quality gate, approval |
| `SYSTEM_ONE_BACKEND` (via `require_backend` / `classify` spec None) | – | System One group |
| `ROUTER_SHADOW_MODE` (raw `os.environ`) | unset | runner_facade (log only) |

All settings must be read **at call time**, not cached at import, because tests mutate them per test.

### 3.9 Config fields consumed (owned by group 01, listed so the port does not miss a field)

- `RouterConfig`: `routing_strategy`, `routing_model`, `routing_temperature`, `routing_max_tokens`, `system_one_backend`, `system_one_min_confidence`, `tier_classifier`, `tier_classifier_llm_model`, `tier_classifier_temperature`, `tier_classifier_max_tokens`, `tier_classifier_heuristic_shortcut`, `tier_router_api_base`, `tier_router_api_key`, `tier_local_router_api_base`, `tier_local_router_api_key`, `tier_nano_model`, `tier_fast_model`, `tier_light_model`, `tier_balanced_model`, `tier_heavy_model`, `tier_specialist_model`, `tier_frontier_model`, `tier_force_completion_model`, `tier_heavy_temperature`, `tier_light_temperature`, `tier_completion_max_tokens`, `to_dict()`.
- `SequentialConfig`: `pass_full_history`, `fail_strategy`, `pipeline_context_max_chars`, `to_dict()`.
- `ParallelConfig`: `merge_strategy`, `fail_strategy`, `timeout`, `summary_prompt`, `summary_model`, `summary_temperature`, `to_dict()`.
- `LoopConfig`: `to_dict()`.
- `ReflectionConfig`: `critique_prompt`, `max_reflections`, `reflection_model`, `reflection_temperature`, `reflection_max_tokens`, `verdict_mode`, `system_one_backend`, `system_one_pass_threshold`.
- `PlanningConfig`: `max_steps`, `enable_replanning`, `replan_on_failure`, `planning_model`, `planning_temperature`, `fail_strategy`, `strict_agent_pool`, `to_dict()`.
- `TerminationConfig`: `type`, `max_iterations`, `decision_prompt`, `decision_temperature`, `decision_max_tokens`, `tool_name`, `pattern`, `condition`, `system_one_backend`, `system_one_threshold`.
- `Handoff`: `target_agent`, `description`, `transfer_history`, `summarize_history`, `summarization_mode`, `recent_turns`, `return_to_parent`.
- `HandoffData`: `handoff_id`, `from_agent`, `to_agent`, `reason`, `context`, `history`, `history_summary`, `metadata`.
- `HandoffResult`: `success`, `returned_to_parent`, `error`.
- `Route`: `agent_name`, `description`, `condition`, `priority`, `dispatch_priority`, `to_dict()`.
- `HistorySummarizationMode` values: `"full"`, `"summary"`, `"recent_n"`, `"hybrid"`.

### 3.10 Run-state Redis format (shared with Python processes)

- Key `orchestrator:run_state:{run_id}`. The value is `json.dumps(RunState.to_dict())`; group 01 owns the shape. It is written with `SETEX ttl` (default `86400`).
- Index sets `orchestrator:run_state:idx:session:{session_id}` and `orchestrator:run_state:idx:user:{user_id}`. Each is updated by `SADD run_id` plus `EXPIRE ttl`, and only when the id is truthy.
- `save` calls `state.update_timestamp()` first. The operation order is setex, then the session index, then the user index. It is not atomic, and a pipeline gives the same result.
- `load` returns None when disabled, missing, or on any error (logged as `"Failed to load run state: %s"`).
- `update_status`: load, set the status, set `metadata["error"]` if truthy, save, return the state.
- `delete` returns a bool and does **not** remove index entries.
- `list_by_session` / `list_by_user` return a list (any order) and `[]` on errors.
- `list_active` runs `KEYS orchestrator:run_state:run_*`, gets each key, and keeps status RUNNING. It relies on run ids starting with `run_`.
- `close` closes the client and sets `_initialized=False`.
- Constructor defaults:
  - `redis_host or settings.session_redis_host`, `port or …`, `password or …` (falsy falls back)
  - `db if not None else settings.session_redis_db`
  - `state_ttl 86400`, `auto_initialize True`
  - timeouts 5s
- Logs: `"Run state manager initialized"` (info, extra host/port); `"Redis not installed, state persistence disabled"`; `"Failed to connect to Redis for state persistence: %s"` (warning). Tests assert the absence of this warning when persistence is off. That check lives in group 01's context service, but the text must match.
- Globals: `initialize_global_state_manager(host, port, ttl)` runs only once (it then returns `manager.is_enabled`). `get_global_state_manager()` auto-initialises.

### 3.11 Regex translations (Python `re` → JS)

| Python | JS |
|---|---|
| `_LEADING_NOISE = r"^[\s>*_#`\-]+"` (loop, reflection) | `/^[\s>*_#`\-]+/u` (note: Python `\s` excludes `﻿`, JS includes it. Use an explicit Python whitespace class: `/^[\t\n\v\f\r\x1c-\x1f \x85\xa0  -     　>*_#`\-]+/u`) |
| `_COMPLETE_WORD = r"COMPLETE\b"` + `.match` | `/^COMPLETE(?![\p{L}\p{N}_])/iu` |
| `_PASS_WORD = r"PASS(?:ED)?\b"` + `.match` | `/^PASS(?:ED)?(?![\p{L}\p{N}_])/iu` |
| `_FIELD.format(name)` = `^[\s>*_#`\-]*{name}[\s*_`]*[:=][\s*_`]*` + `(\d*\.?\d+)` / `(.+)$` with `re.I` and `.match` | build with the same Python whitespace class; `\d` → `[0-9]` (decision: ASCII digits only, documented divergence for non-ASCII digits, which Python's `float()` would accept); `(.+)$` → `(.+)$` without the `m` flag (lines never contain `\n` after `pySplitlines`) |
| `_TIER_RE = r'"tier"\s*:\s*"([^"]+)"'` (i) | `/"tier"\s*:\s*"([^"]+)"/iu` with the Python `\s` class |
| `rf"\b{re.escape(name)}\b"` | `new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, 'u')` |
| router `_names`: `(?<![\w-]){esc}(?![\w-])` | `(?<![\p{L}\p{N}_-])${esc}(?![\p{L}\p{N}_-])` with `u` |
| `re.findall(r"\w+", s)` | `s.match(/[\p{L}\p{N}_]+/gu) ?? []` |
| planner `r"```(?:json)?\s*(\{.*?\})\s*```"` with DOTALL | `/```(?:json)?\s*(\{[\s\S]*?\})\s*```/u` |
| user `TerminationConfig.pattern` | `compilePyRegex(pattern)` (§4.7) |

---

## 4. Things that cannot be ported 1:1, and the decided approach

### 4.1 Task cancellation (Parallel / Scatter timeouts, DAG abort, Debate)

- Python `task.cancel()` stops the coroutine at its next await. JS promises cannot be cancelled.
- **Decision**:
  - Each branch gets an `AbortController`. Add an `abortSignal?: AbortSignal` field to `RunContext.branchCopy()` output, coordinated with group 01, and `runner.run` / `LLMClient` must honour it.
  - On timeout, `controller.abort(new TimeoutError())` and set `branchRecorder.closed = true`. `TraceRecorder.record` becomes a no-op when closed (internal flag, not serialised).
  - The orchestrator does **not** await the aborted promise. Attach a `.catch(()=>{})` so it does not cause an unhandled rejection.
  - Result-map semantics stay identical: unfinished → `TimeoutError("Task timed out")` (Parallel) or `"Timed out"` (Scatter). Timer is `setTimeout(timeout*1000)`, cleared on completion. `timeout=None` means no timer.
- `absorb` must snapshot `[...branchRec.trace.steps]` before iterating, so that late appends from a still-running aborted branch cannot leak into the parent.
- DAG abort does not cancel running stages in Python either, so there is no change: implement `abort` as a deferred promise and `_wait_any` as `Promise.race([depDeferred.promise, abortDeferred.promise])`.
- `asyncio.gather(return_exceptions=True)` maps to `Promise.allSettled`. Python would also capture `CancelledError` (BaseException) and then crash on `.content`. Ignore this unreachable path.

### 4.2 contextvars-based ambient state

- `SpanScope`, `get_current_span_id`, `get_current_trace_id` and `use_active_policy` (inside `publish_active_policy`) rely on contextvars. In TS they come from AsyncLocalStorage, owned by the observability and core groups.
- Concurrent branches spawned with `asyncio.create_task` copy the context at creation. In JS, promises created inside `als.run()` inherit the store, which is equivalent.
- `publish_active_policy`:
  - Implement it as `export function publishActivePolicy<T extends (...a:any[])=>Promise<any>>(method: T): T`. It returns a wrapper that finds the `RunContext` in the args (keyword-style: a trailing options object with `context`; positional: `instanceof RunContext`) and runs the method inside `useActivePolicy(this.policyStore, this.name, ctx, fn)`.
  - It sets `wrapper.publishesActivePolicy = true`.
  - Apply it in each class with `execute = publishActivePolicy(async function(this: X, ...) {...})` as a prototype assignment, or a TS 5 stage-3 method decorator (`@publishActivePolicy`). **Decision:** stage-3 decorators are allowed (TS 5.x, `experimentalDecorators: false`). Fall back to prototype assignment if the build tool rejects them.

### 4.3 Sync-constructor Redis connect (RunStateManager)

- Python's `__init__` connects and pings synchronously.
- **Decision**:
  - The constructor stores the config. When `autoInitialize` is set, it starts `this.ready = this.initialize()` (a `Promise<boolean>`, never rejects).
  - `initialize()` is async and idempotent (a shared in-flight promise replaces `threading.Lock`). It uses `new Redis({host, port, password, db, lazyConnect:true, connectTimeout:5000, commandTimeout:5000, enableOfflineQueue:false, maxRetriesPerRequest:1})`, then `await connect()` and `await ping()`.
  - On failure it disconnects, logs the same warning, and returns false. A dynamic `import('ioredis')` failure maps to the "Redis not installed" branch.
  - Every async method starts with `await this.ready`. The `isEnabled` getter is synchronous and is false until ready.
  - `initializeGlobalStateManager()` becomes async and returns `Promise<boolean>`. `getGlobalStateManager()` stays synchronous and returns the instance (its readiness resolves lazily).
  - Document the async change in the TS API notes. It is the only signature change in this group.

### 4.4 `fnmatch` vs picomatch

- The plan-wide mapping says fnmatch → picomatch. In this group that is **wrong**: picomatch `*` does not cross `/` and skips dotfiles by default, while Python `fnmatch` `*` matches everything. Tool names and data labels may contain `/` or `.`.
- **Decision:** port `fnmatch.translate` exactly in `@shyftlabs/continuum-core/pycompat/fnmatch.ts`:
  - `*` → `.*`, `?` → `.`
  - `[seq]`, `[!seq]`, with an unclosed `[` taken literally
  - backslash has no special meaning
  - anchored full match with the `s` flag
- Case sensitivity follows POSIX `os.path.normcase` (sensitive), on every platform, including Windows. This is the documented divergence from Python-on-Windows.
- Cache compiled patterns (Python uses `lru_cache(32768)`).

### 4.5 Dataclass inheritance and `__post_init__`

- Workflow agents are `@dataclass` subclasses of `BaseAgent`, with keyword construction and inherited fields. Most **skip** `BaseAgent.__post_init__` (only RouterAgent calls `super().__post_init__()`).
- TS class-field initialisers run *after* `super()` returns, so a base constructor that calls an overridable hook sees uninitialised subclass fields.
- **Decision**, coordinated with group 01 `BaseAgent`:
  - `constructor(opts)` assigns fields and calls `this.postInit()` **only** when `new.target === BaseAgent`.
  - Each workflow class declares fields without initialisers (`declare` or definite assignment), assigns defaults in its constructor after `super(opts)`, and ends with `if (new.target === <ThisClass>) this.postInit();`.
  - `postInit()` overrides do not call `super.postInit()`, except Router.
  - Default factories (`field(default_factory=SequentialConfig)`) become `opts.sequentialConfig ?? new SequentialConfig()`, a fresh instance per agent.
  - `DAGAgent._stages` (`init=False`) is not settable from options.
  - `DebateAgent._NUM_ROUNDS` and `_NUM_DEBATERS` are readonly 1 and 2.
- Python keyword names map to camelCase options (`sequential_config` → `sequentialConfig`, `memory_agent` → `memoryAgent`, …). Accept snake_case aliases too, for JSON-driven construction parity.
- `to_dict()` emits **snake_case** keys and calls `super.toDict()`.

### 4.6 Import cycles

- In Python, `smart_layer/__init__` is lazy because `runner_facade` imports `RouterAgent`, and `runner.py` imports both.
- In TS ESM, `class X extends BaseAgent` evaluated during a cycle throws `ReferenceError`.
- **Rules:**
  1. `smart-layer/runner-facade.ts` uses `import type { RouterAgent }` only.
  2. `runner.ts` (group 01) must not import `workflow/router.ts` at runtime. Its isinstance check becomes a duck check, `agent.routerConfig?.routingStrategy === 'model_tier'`, or a `Symbol.for('continuum.RouterAgent')` brand set in the RouterAgent constructor.
  3. `agent/config.ts` imports `validateGateSettings` from `workflow/quality-gate.ts`, a leaf module with no agent imports. Allowed.
  4. Workflow modules import `runner` types with `import type` only.
  5. `trace` is a separate package with no agent imports.

  Enforce with `madge --circular` in CI for `packages/agent`.

### 4.7 User-supplied Python regex (`TerminationConfig.pattern`)

- **Decision:** `compilePyRegex(src)` in pycompat:
  - translates `(?P<name>` → `(?<name>`, `(?P=name)` → `\k<name>`
  - turns leading inline flags `(?aiLmsux)` into JS flags (`i`, `m`, `s`; `x` is verbose: strip whitespace and comments; `a`/`L`/`u` ignored)
  - `\A` → `^` (without `m`), `\Z` → `$(?![\s\S])`
  - always adds `u`
  - rejects unsupported constructs (conditional groups `(?(1)…)`, possessive quantifiers) with a clear `ValueError("pattern uses Python-only regex syntax: …")`

  This is a documented divergence: Python would accept them.

### 4.8 Threads and `asyncio.to_thread`

RunStateManager wraps sync redis-py calls in threads. With async ioredis no threads are needed, so drop the threads. `threading.Lock` for the globals is not needed in single-threaded JS. Keep the "initialise once" guard with a module-level promise.

### 4.9 `lru_cache` on `get_trace_store`

Use a module-level `let cached: TraceStore | undefined`. Expose `getTraceStore.cacheClear = () => { cached = undefined }` so Python tests that call `get_trace_store.cache_clear()` port 1:1.

### 4.10 Datetime precision

JS `Date` has millisecond precision, Python microsecond. Use the `PyDateTime` round-trip approach in §3.3. New timestamps written by JS have microseconds `ms*1000`, which Python reads without problems.

### 4.11 `deepcopy` of non-plain objects

Messages and trace payloads (`Any`) may contain class instances in Python (pydantic models in tool outputs). `structuredClone` drops prototypes and throws on functions. Use `structuredClone` with a catch fallback to `pyJsonDumps` round-trip. If even that fails, keep the reference, and note that a Python deepcopy would have succeeded. This is rare. Python's `asdict()` would deep-copy them, and json.dumps would later fail and be swallowed by the store.

### 4.12 Runtime-checkable Protocols

`TraceStore` → `interface` + `isTraceStore(x): x is TraceStore` (checks that `save`, `get` and `delete` are functions). The ported `test_all_backends_satisfy_protocol` uses this guard.

### 4.13 Logging

Python `%s` lazy formatting with `extra={}` maps to the core logger's equivalent. Messages are not part of the wire format, except where tests assert them through `caplog` (`test_loop_system_one`, `test_workflow_check_failures`, `test_persist_state_default`, `test_log_canary`, `test_log_content_redaction`). Port those strings verbatim; every `logger.*` text in these files should be copied as-is. Content-bearing values must keep going through `log_content(...)`. The canary tests check that user content never reaches logs by default.

### 4.14 Edge / browser support

- `@shyftlabs/continuum-trace` core (types, diff, fork, recorder, Null and InMemory stores) is fully edge-safe. `RedisTraceStore` accepts an injected `RedisLike` (Upstash REST client works: `setex/get/del` names match).
- `RunStateManager` is Node/Bun/Deno only (TCP Redis). Edge users can pass an injected client with an equivalent `RedisLike` extended with `sadd/expire/smembers/keys`. Upstash supports these, except that `KEYS` should be avoided. Note this.
- Workflow agents are edge-safe provided the LLM client and observability are.

---

## 5. Tests

### 5.1 Test files covering this group

Counts are from `tests_inventory.json` (test functions; parametrised cases expand further at runtime). Fixtures and fakes come from grep over each file.

| Test file | Level | Lines | Tests | Covers (this group) | Fixtures / fakes used | Vitest equivalent |
|---|---|---|---|---|---|---|
| `tests/unit/agent/trace/test_trace_types.py` | unit | 131 | 9 | trace/types round-trip, metrics, schema, kind value, TraceDetail | none | plain vitest |
| `tests/unit/agent/trace/test_trace_store.py` | unit | 56 | 3 | store protocol, InMemory round-trip/delete, Null | `InMemoryTraceStore` | plain |
| `tests/unit/agent/trace/test_trace_recorder.py` | unit | 100 | 6 | recorder vocabulary, handoff chain, span id stamp, error step, last_step_id, new kinds | monkeypatch `get_current_span_id` | `vi.mock('@shyftlabs/continuum-observability/context')` |
| `tests/unit/agent/trace/test_trace_fork_diff.py` | unit | 126 | 11 | `apply_override`, `diff_traces` | none | plain |
| `tests/unit/agent/trace/test_trace_finalizer.py` | unit | 98 | 5 | `get_trace_store`/`trace_detail` with run_finalizer (group 01) | `InMemoryTraceStore`, MagicMock, monkeypatch settings | `vi.fn`, settings override helper, `getTraceStore.cacheClear()` |
| `tests/unit/test_decision_trace_data_label_gate.py` | unit | 164 | 7 | `redacted_copy`, `redaction_marker` (+ finalizer gate) | none | plain |
| `tests/integration/test_trace_store_redis.py` | integration (`redis` mark) | 103 | 4 | RedisTraceStore real connection path, prefix isolation, TTL, `scan_iter` cleanup | live Redis on `SESSION_REDIS_*` (6380), skip if unreachable | `@testcontainers/redis` (or docker-compose service) + `describe.skipIf`; cleanup via `scanStream` |
| `tests/unit/agent/trace/test_trace_ordered_capture.py` | unit | 54 | 1 | `absorb` ordering | none | plain |
| `tests/unit/agent/trace/test_sequential_segmentation.py` | unit | 58 | 2 | `segment_by_markers` (markers + fallback) | none | plain |
| `tests/unit/agent/trace/test_trace_planner_serialization.py` | unit | 46 | 1 | plan embedded in marker survives to_dict/from_dict | none | plain |
| `tests/unit/agent/trace/test_trace_fork_workflow.py` | unit | 96 | 3 | Forkable dispatch, Sequential/Router resume | `FakeForkable`, monkeypatch | TS fake class + settings override |
| `tests/unit/agent/trace/test_trace_fork_loop.py` | unit | 124 | 3 | Loop `resume_from` | `FakeRunner`, monkeypatch | `FakeRunner implements WorkflowRunner` |
| `tests/unit/agent/trace/test_trace_fork_reflection.py` | unit | 118 | 3 | Reflection `resume_from` | `FakeRunner`, monkeypatch | same |
| `tests/unit/agent/trace/test_trace_fork_supervised.py` | unit | 121 | 3 | Supervised `resume_from` | `FakeRunner`, monkeypatch | same |
| `tests/unit/agent/trace/test_trace_fork_parallel.py` | unit | 169 | 3 | Parallel branch re-run + re-merge | `_FakeRunner` | same |
| `tests/unit/agent/trace/test_trace_fork_scatter.py` | unit | 188 | 4 | Scatter branch / gather resume | `FakeRunner` | same |
| `tests/unit/agent/trace/test_trace_fork_debate.py` | unit | 235 | 5 | Debate round- and judge-level resume | `FakeRunner`, monkeypatch | same |
| `tests/unit/agent/trace/test_trace_fork_planner.py` | unit | 226 | 5 | Planner stage-0 re-plan, mid-plan resume, missing-plan error | `_FakeRunner`, monkeypatch | same |
| `tests/unit/agent/trace/test_trace_fork_data_labels.py` | unit | 89 | 5 | `data_labels` on steps seed fork (runner) | monkeypatch | settings override |
| `tests/unit/agent/trace/test_fork_memory_guard.py` | unit | 45 | 1 | forked run never writes memory (runner + trace) | AsyncMock | `vi.fn` |
| `tests/unit/agent/trace/test_trace_executor_capture.py` | unit | 268 | 9 | recorder usage by executor (group 01) | AsyncMock, `FakeToolCall`, `FakeFn` | `vi.fn` + plain fakes |
| `tests/unit/agent/trace/test_trace_streaming_model_tier.py` | unit | 87 | 1 | ROUTING/LLM trace during streamed model_tier | monkeypatch | settings override + fake LLM stream (async generator) |
| `tests/unit/agent/test_smart_layer.py` | unit | 406 | 28 | heuristics, json_parse, resolve, classifier config/modes/errors, facade run/stream | AsyncMock, MagicMock, monkeypatch (settings, env) | `vi.fn`, `vi.stubEnv`, settings override |
| `tests/unit/agent/test_router_env_overrides.py` | unit | 115 | 6 | `LLM_ROUTE_*` → RouterConfig (group 01) consumed by classifier | monkeypatch settings | settings override |
| `tests/unit/agent/test_router_priority.py` | unit | 89 | 8 | `_stamp_priority`, rule-based sort | none | plain |
| `tests/unit/agent/test_router_system_one.py` | unit | 416 | 29 | `_system_one_route`, kill switch, min confidence, require_backend at construction | `FakeClassifier`, `set_container`/`get_container`, AsyncMock, monkeypatch, parametrize | fake `ISystemOneClassifier` + `setContainer()` test helper; `it.each` |
| `tests/unit/system_one/test_registry.py` | unit | 139 | 15 | RouterAgent construction with System One registry (partial) | monkeypatch | settings override |
| `tests/unit/agent/test_runner_workflow_dispatch.py` | unit | 240 | 8 | runner → workflow `execute` / model_tier dispatch | AsyncMock, MagicMock, `get_container` | `vi.fn`, container helper |
| `tests/unit/agent/test_workflow_policy_scope.py` | unit | 114 | 4 | `publish_active_policy` marker on every workflow `execute`, positional/keyword ctx | `FakeWorkflow`, MagicMock | assert `X.prototype.execute.publishesActivePolicy` |
| `tests/unit/agent/test_dag_agent.py` | unit | 399 | 18 | DAG build, cycles, gating, merge, FAIL_FAST/CONTINUE, terminals | AsyncMock (20), MagicMock | `vi.fn` returning deferred promises for ordering |
| `tests/unit/agent/test_debate_excerpts.py` | unit | 118 | 7 | `_prepare_excerpts` truncation/summarise | none | plain |
| `tests/unit/agent/test_loop_system_one.py` | unit | 216 | 14 | Loop SYSTEM_ONE_CLASSIFIER, fallback, kill switch, `COMPLETE` parsing | `FakeClassifier`, `set_container`, caplog, monkeypatch, `SYSTEM_ONE_DISABLED` | fake classifier, log capture spy |
| `tests/unit/agent/test_reflection_temperature.py` | unit | 67 | 3 | critique temperature inheritance | AsyncMock | `vi.fn` |
| `tests/unit/agent/test_workflow_temperature.py` | unit | 71 | 2 | scatter/debate/supervised temperatures | AsyncMock | `vi.fn` |
| `tests/unit/agent/test_workflow_verdict_parsing.py` | unit | 138 | 6 | `is_pass_verdict`, supervised SCORE/FEEDBACK parsing | AsyncMock, MagicMock, parametrize | `it.each` |
| `tests/unit/agent/test_workflow_system_one_gate.py` | unit | 451 | 30 | `_quality_gate` for reflection/supervised, validate settings | `FakeClassifier`, `set_container`, monkeypatch, parametrize | fake classifier + `it.each` |
| `tests/unit/agent/test_workflow_judge_calls.py` | unit | 561 | 33 | judge/critic/supervisor/termination LLM call configs (max_tokens, request inclusion), System One | AsyncMock, MagicMock, parametrize (11), `SYSTEM_ONE` | `vi.fn` capturing `chat` args |
| `tests/unit/agent/test_workflow_check_failures.py` | unit | 248 | 11 | no-verdict / no-score paths, ERROR responses | AsyncMock, MagicMock, caplog, parametrize | log spy |
| `tests/unit/agent/test_workflow_error_propagation.py` | unit | 222 | 4 | ERROR status propagation in loop/reflection/supervised/planner | AsyncMock, MagicMock, `get_container` | `vi.fn` |
| `tests/unit/agent/test_workflow_memory_agent.py` | unit | 477 | 24 | `memory_agent` / `save_turn` guards for every orchestrator | AsyncMock, MagicMock, `get_container` | `vi.fn` |
| `tests/unit/agent/test_workflow_trace_grouping.py` | unit | 232 | 10 | runner `_run_workflow_agent` trace lifecycle (group 01) with workflow stubs | AsyncMock, MagicMock, `get_container` | `vi.fn` |
| `tests/unit/test_workflow_transparency.py` | unit | 409 | 12 | spans/metadata/agents_used across workflows | AsyncMock (22), MagicMock (30) | `vi.fn` + span recorder fake (observability test helper) |
| `tests/unit/test_docs_agent_imports.py` | unit | 50 | 3 | documented imports resolve; every workflow factory exported | parametrize over `docs/agent.md` | TS: parse docs code blocks and `await import()` each named export from the package barrel |
| `tests/unit/agent/test_handoff_content_trust.py` | unit | 529 | 29 | F4 fencing: summaries, tool fencing, handoff framing roles, merging into user message | AsyncMock, MagicMock | `vi.fn` + real `fenceUntrusted` |
| `tests/integration/test_handoff_summarization_adversarial.py` | integration (no live services) | 235 | 20 | `_find_turn_boundary` edge cases, modes, truncation, nested-history parse | `FakeLLM` | plain fake LLM class |
| `tests/integration/test_handoff_depth_adversarial.py` | integration (mocks) | 507 | 12 | validate_handoff depth/cycle/not-allowed, executor stack | AsyncMock, MagicMock | `vi.fn` |
| `tests/integration/test_handoff_stack_cleanup_adversarial.py` | integration (mocks) | 267 | 3 | agent_stack cleanup after handoff | AsyncMock, MagicMock, `FakeToolCall` | `vi.fn` |
| `tests/unit/test_handoff_context.py` | unit | 313 | 11 | `build_handoff_messages`, session_id scaffolding, tool filtering | AsyncMock, MagicMock (27) | `vi.fn` |
| `tests/unit/test_handoff_lifecycle_integration.py` | unit | 201 | 1 | full handoff lifecycle with executor | AsyncMock, MagicMock, `FakeToolCall`/`FakeFn` | `vi.fn` |
| `tests/unit/agent/test_handoff_loop_guard.py` | unit | 308 | 7 | consecutive-handoff guard (executor) using HandoffManager | AsyncMock, `FakeToolCall`/`FakeFn` | `vi.fn` |
| `tests/unit/test_streaming_handoffs.py` | unit | 350 | 8 | streaming handoff branch (group 01) using HandoffManager | MagicMock agent/runner | `vi.fn` |
| `tests/unit/agent/test_approval_system_one.py` | unit | 573 | 32 | `system_one_approval_handler` rules, fnmatch, taint, thresholds, errors, kill switch, wiring | `FakeClassifier`, `set_container`, AsyncMock, MagicMock, monkeypatch, parametrize | fake classifier, `it.each` |
| `tests/unit/test_persist_state_default.py` | unit | 139 | 8 | persistence off by default; `get_global_state_manager` never called (context service, group 01) | `FakeAgent`, `FakeCtx`, caplog, monkeypatch | `vi.spyOn(persistence, 'getGlobalStateManager')` + log spy |
| `tests/unit/test_log_canary.py` | unit | 955 | 43 | (partial, 17 refs) no user content in logs from reflection/debate/scatter/planner/supervised/parallel/router/handoff | many | log spy + canary strings |
| `tests/unit/test_log_content_redaction.py` | unit | 562 | 34 | (partial) `log_content` usage in workflow logs | settings, logging | log spy |
| `tests/e2e/test_decision_trace.py` | e2e (real LLM + Redis) | 77 | 1 | single-agent trace persisted | real services, `skip_if_no_api_key`, monkeypatch | `describe.skipIf(!process.env.OPENAI_API_KEY)` + testcontainers Redis |
| `tests/e2e/test_decision_trace_fork.py` | e2e | 83 | 1 | real fork | same | same |
| `tests/e2e/test_decision_trace_multi_agent.py` | e2e | 123 | 1 | handoff trace tree | same | same |
| `tests/e2e/test_decision_trace_phase56.py` | e2e | 187 | 2 | ordered capture for parallel/scatter/debate | same | same |
| `tests/e2e/test_decision_trace_streaming.py` | e2e | 159 | 3 | streaming trace | same | same |
| `tests/e2e/test_decision_trace_workflow.py` | e2e | 213 | 3 | workflow trace ownership | same | same |
| `tests/e2e/test_agent_handoffs.py` | e2e | 236 | 3 | real handoffs, depth limits, cycle detection | real LLM | same |
| `tests/e2e/test_agent_edge_cases.py`, `tests/e2e/test_agent_run.py` | e2e | 732 / 194 | 13 / 6 | touch persistence settings (3 / 1 refs) | real services | same |

Total directly relevant: **about 583 test functions** across the 62 files above (the inventory "tests" column). 405 are unit tests that run fully offline.

### 5.2 Fixture and fake translation rules

- **No fakeredis in this group.** Unit tests use `InMemoryTraceStore` or an injected client. In TS, inject `ioredis-mock` into `RedisTraceStore({client})` and `RunStateManager` (add a `client?` constructor option, which is new but harmless) for offline tests of the Redis paths. Integration uses `@testcontainers/redis` with the image `redis:7`. The suites honour `SESSION_REDIS_HOST/PORT/PASSWORD` when set, and skip when Docker is unavailable.
- **AsyncMock / MagicMock runner and LLM** → `vi.fn().mockResolvedValue(...)`. For ordering-sensitive DAG, Parallel and Scatter tests, use manual deferreds (`Promise.withResolvers`, Node 22) and `vi.useFakeTimers()` for timeouts (`vi.advanceTimersByTimeAsync`).
- **FakeRunner classes** → one shared `tests/helpers/fake-runner.ts` implementing `WorkflowRunner`: `run`, `ensureRecorder` (real implementation using `isTraceEnabled`), `persistDecisionTrace` (pushes to an array), `saveTurn` spy, `getAgent` registry, `llmClient`. The fake records steps through the context's recorder, as the Python fakes do.
- **FakeClassifier + `set_container`/`get_container`** → System One group test helper `makeFakeClassifier({probabilities, labels, error})` plus core `setContainer(c)` / `resetContainer()` in `afterEach`.
- **monkeypatch settings** → `withSettings({decision_trace_enabled: true, ...})`, a helper that patches the live settings object and restores it in `afterEach` (requires the §3.8 live-read rule). Env (`SYSTEM_ONE_DISABLED`, `ROUTER_SHADOW_MODE`) → `vi.stubEnv` + `vi.unstubAllEnvs`.
- **monkeypatch module functions** (`get_current_span_id`, `get_global_state_manager`) → `vi.mock(path, factory)` or `vi.spyOn(moduleNamespace, 'fn')`. This needs ESM live bindings, so export functions as `export function`, not `export const` objects that get copied.
- **caplog** → the core logger exposes `captureLogs()` returning records with `{level, message, args}`. Assert on the formatted message.
- **pytest.mark.parametrize** → `it.each([...])`.
- **pytest-asyncio** → vitest async tests (native).
- **e2e skip helpers** (`skip_if_no_api_key`, `skip_on_api_error`) → `describe.skipIf` plus a wrapper that converts provider 5xx/429 into `ctx.skip()`.
- **Python-only test mechanics to drop or rewrite**:
  - `get_trace_store.cache_clear()` → `getTraceStore.cacheClear()`
  - `dataclasses.fields` introspection → explicit key lists
  - `isinstance(x, TraceStore)` → `isTraceStore(x)`
  - `getattr(cls.execute, "__publishes_active_policy__")` → `.publishesActivePolicy`
- **Parity fixtures** (new, required): `tests/fixtures/py-traces/*.json`, generated once by running the Python implementation (a small script in `scripts/gen-parity-fixtures.py` run against the clone). Covers a trace with every StepKind, branch absorb, the planner plan marker, a redacted copy, non-ASCII content, microsecond timestamps, and a run-state blob. TS tests assert that `pyJsonDumps(DecisionTrace.fromDict(JSON.parse(x)).toDict()) === x` byte-for-byte.

---

## 6. Work packages

WPs are ordered. Sizes are Python lines ported. "Effort" assumes one coding agent with the plan open; it includes writing the vitest ports and parity fixtures.

### 02-agent-orchestration-WP1: Decision trace package and pycompat helpers
- **Files**: `trace/__init__.py` (35), `trace/types.py` (232), `trace/diff.py` (57), `trace/fork.py` (55), `trace/recorder.py` (313), `trace/store.py` (132), `trace/config.py` (56) = **880 lines**. Also `packages/core/src/pycompat/*` (pyStr, pyStrErr, pyRepr, pyJsonDumps, pyIsoformat/parsePyIsoformat, cpLen/cpSlice, pyStrip/pySplitWs/pySplitlines, pyIsDigit, pyTruthy, pyDeepEqual, sortCodepoint, pyFloatStr, pyRound, escapeRegExp, compilePyRegex, fnmatch), **only if** the core group's plan does not already own them. Check `plan/00-*`/`01-*` first.
- **Depends on**: core group (settings, logger), observability group (`getCurrentSpanId` from the ALS context module).
- **Acceptance**:
  - ported `test_trace_types.py` (9), `test_trace_store.py` (3), `test_trace_recorder.py` (6), `test_trace_fork_diff.py` (11), `test_trace_ordered_capture.py` (1), `test_decision_trace_data_label_gate.py` (the `redacted_copy`/`redaction_marker` cases)
  - `test_trace_store_redis.py` (4) on testcontainers
  - the byte-parity fixture round-trip for traces
  - unit tests for every pycompat helper, including the §3.1 edge cases (astral characters, `\x1c` whitespace, `None` rendering, list repr quoting, `ensure_ascii` surrogate escaping, fnmatch `*` crossing `/`)
- **Effort**: about 1 agent-day (0.5 for trace, 0.5 for pycompat if it is needed).

### 02-agent-orchestration-WP2: Smart-layer core and run-state persistence
- **Files**: `smart_layer/types.py` (75), `defaults.py` (34), `errors.py` (5), `heuristics.py` (74), `json_parse.py` (88), `resolve.py` (47), `classifier.py` (198), `completion.py` (45), `persistence/__init__.py` (17), `persistence/state.py` (474) = **1,057 lines**.
- **Depends on**: WP1 (pycompat), group 01 `RouterConfig` / `RunState` / `RunStatus` / exceptions, the LLM group's `LLMConfig` + `LLMClient.chat`, core settings.
- **Acceptance**:
  - the ported `test_smart_layer.py` cases for heuristics, parsing, resolve, classifier config, modes and errors (about 20 of 28; the facade cases are in WP4)
  - `test_router_env_overrides.py` (6) once group 01 config exists
  - new `persistence/state.test.ts` against `ioredis-mock`: save/load/update_status/delete/list_by_session/list_by_user/list_active/key formats/TTL/disabled behaviour, plus run-state byte parity with a Python-written blob
  - `test_persist_state_default.py` (8) once group 01 context service exists
- **Effort**: about 0.75 agent-day.

### 02-agent-orchestration-WP3: Handoff and System One approval handler
- **Files**: `handoff/__init__.py` (25), `handoff/history.py` (498), `handoff/manager.py` (520), `system_one_approval.py` (243) = **1,286 lines**.
- **Depends on**: WP1 (pycompat incl. fnmatch), the LLM group (`fenceUntrusted`, `stripHiddenChars`, `ChatMessage`, `LLMConfig`), observability (`getProviderManager`, `getCurrentTraceId`), the System One group (`classify`, `BinaryQuestion`, `requireBackend`, `systemOneDisabled`, `SystemOneError`), group 01 (`BaseAgent` interface, `Handoff*` types, `AgentEvent`, `EventType`, approval types, handoff exceptions, `generateHandoffId`).
- **Acceptance**:
  - ported `test_handoff_content_trust.py` (29), `test_handoff_summarization_adversarial.py` (20), `test_handoff_context.py` (11), `test_approval_system_one.py` (32)
  - after group 01's executor lands: `test_handoff_depth_adversarial.py` (12), `test_handoff_stack_cleanup_adversarial.py` (3), `test_handoff_lifecycle_integration.py` (1), `test_handoff_loop_guard.py` (7), `test_streaming_handoffs.py` (8)
  - the handoff and approval cases in `test_log_canary.py`
- **Effort**: about 1 agent-day.

### 02-agent-orchestration-WP4: Workflow foundation, Sequential, Router, smart-layer facade
- **Files**: `workflow/_forkable.py` (133), `workflow/_quality_gate.py` (93), `workflow/sequential.py` (393), `workflow/router.py` (636), `smart_layer/runner_facade.py` (249), `smart_layer/__init__.py` (85) = **1,589 lines**. Also create `packages/agent/src/workflow/types.ts` (the `WorkflowRunner` interface) and `tests/helpers/fake-runner.ts`.
- **Depends on**: WP1, WP2 (smart-layer core), group 01 (`BaseAgent` with the `postInit` pattern from §4.5, `publishActivePolicy`, `RunContext.branchCopy`, `AgentResponse`, `TokenUsage`, `Route`, configs, exceptions, `_enrichConfigForGateway`), observability `withSpan`, the System One group.
- **Acceptance**:
  - ported `test_sequential_segmentation.py` (2), `test_trace_fork_workflow.py` (3), `test_router_priority.py` (8), `test_router_system_one.py` (29), the facade cases of `test_smart_layer.py`, `test_trace_streaming_model_tier.py` (1), the RouterAgent cases of `system_one/test_registry.py`
  - the Sequential/Router parts of `test_workflow_memory_agent.py`, `test_workflow_policy_scope.py`, `test_workflow_transparency.py`
  - after the group 01 runner: `test_runner_workflow_dispatch.py` (8), `test_trace_fork_data_labels.py` (5), `test_fork_memory_guard.py` (1)
  - `madge --circular packages/agent/src` is clean
- **Effort**: about 1–1.25 agent-days.

### 02-agent-orchestration-WP5: Concurrent orchestrators (Parallel, Scatter, DAG)
- **Files**: `workflow/parallel.py` (482), `workflow/scatter.py` (650), `workflow/dag.py` (460) = **1,592 lines**.
- **Depends on**: WP4 (forkable helpers, fake runner), WP1 (recorder `absorb` + the `closed` flag), group 01 (`RunContext.abortSignal` from §4.1, `runner.run` honouring the signal), container access for the LLM merge.
- **Acceptance**:
  - ported `test_dag_agent.py` (18), `test_trace_fork_parallel.py` (3), `test_trace_fork_scatter.py` (4)
  - the Parallel/Scatter/DAG parts of `test_workflow_memory_agent.py`, `test_workflow_temperature.py` (scatter case), `test_workflow_transparency.py`, `test_log_canary.py`
  - new timeout tests with fake timers: an unfinished branch maps to `TimeoutError("Task timed out")` / `"Timed out"`, the aborted branch's signal fires, and no late steps leak into the parent trace
  - a STRUCTURED merge byte-equal to Python for a non-ASCII and integer-like-name fixture
- **Effort**: about 1.25 agent-days (XL parity on cancellation and ordering).

### 02-agent-orchestration-WP6: Iterative and quality-gated orchestrators (Loop, Reflection, Supervised)
- **Files**: `workflow/loop.py` (568), `workflow/reflection.py` (589), `workflow/supervised.py` (697) = **1,854 lines**.
- **Depends on**: WP4 (quality gate, forkable, fake runner), the System One group, group 01 configs (`TerminationConfig`, `ReflectionConfig`, `DEFAULT_CRITIQUE_PROMPT`), pycompat `compilePyRegex` and `pySplitlines`.
- **Acceptance**:
  - ported `test_loop_system_one.py` (14), `test_trace_fork_loop.py` (3), `test_trace_fork_reflection.py` (3), `test_trace_fork_supervised.py` (3), `test_reflection_temperature.py` (3), `test_workflow_verdict_parsing.py` (6), `test_workflow_system_one_gate.py` (30), `test_workflow_judge_calls.py` (33), `test_workflow_check_failures.py` (11), `test_workflow_temperature.py` (supervised case)
  - the Loop/Reflection/Supervised parts of `test_workflow_error_propagation.py`, `test_workflow_memory_agent.py`, `test_log_canary.py`, `test_log_content_redaction.py`
- **Effort**: about 1.25 agent-days.

### 02-agent-orchestration-WP7: Debate, Planner, workflow barrel and end-to-end
- **Files**: `workflow/debate.py` (765), `workflow/planner.py` (888), `workflow/__init__.py` (53) = **1,706 lines**. Also wire the `@shyftlabs/continuum-agent` barrel re-exports in §1.2 (coordinated with group 01).
- **Depends on**: WP4–WP6, the group 01 runner (`ensureRecorder`, `persistDecisionTrace`, `fork`), core container.
- **Acceptance**:
  - ported `test_debate_excerpts.py` (7), `test_trace_fork_debate.py` (5), `test_trace_fork_planner.py` (5), `test_trace_planner_serialization.py` (1)
  - the full `test_workflow_memory_agent.py` (24), `test_workflow_error_propagation.py` (4), `test_workflow_transparency.py` (12), `test_workflow_policy_scope.py` (4, all classes), `test_workflow_trace_grouping.py` (10), `test_docs_agent_imports.py` (3)
  - the remaining `test_log_canary.py` / `test_log_content_redaction.py` workflow cases
  - e2e (gated on keys and Docker): `test_decision_trace.py`, `_fork`, `_multi_agent`, `_phase56`, `_streaming`, `_workflow`, `test_agent_handoffs.py`
  - a cross-language smoke test: a trace written by Python into Redis is read and forked by TS, and the reverse
- **Effort**: about 1.25 agent-days.

### Summary

| WP | Python lines | Depends on | Effort |
|---|---|---|---|
| WP1 trace + pycompat | 880 (+ helpers) | core, observability | ~1 day |
| WP2 smart-layer core + persistence | 1,057 | WP1, 01 types/config, llm | ~0.75 day |
| WP3 handoff + approval | 1,286 | WP1, llm, observability, system_one, 01 types | ~1 day |
| WP4 forkable, quality gate, Sequential, Router, facade | 1,589 | WP1, WP2, 01 BaseAgent / context utils | ~1.25 days |
| WP5 Parallel, Scatter, DAG | 1,592 | WP4, 01 abort signal | ~1.25 days |
| WP6 Loop, Reflection, Supervised | 1,854 | WP4, system_one | ~1.25 days |
| WP7 Debate, Planner, barrel, e2e | 1,706 | WP4–6, 01 runner | ~1.25 days |
| **Total** | **9,964** | | **~7.75 agent-days** |

Critical path across groups: WP1 → WP2/WP3 → (group 01 runner) → WP4 → WP5/WP6 in parallel → WP7.
