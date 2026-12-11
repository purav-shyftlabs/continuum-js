// Port of continuum/evaluation/langfuse_datasets.py: Langfuse dataset and score management through
// the observability LangfuseClient wrapper. Python's v2 SDK is sync; every method here is async
// (spec 07 §4 decision 18), the behaviour is otherwise identical.
import { getLogger, isPlainObject, locateContainer, pyStr } from "@shyftlabs/continuum-core";
import { pyGet } from "./py.js";
import { EvalCase, type EvalResult } from "./types.js";

const logger = getLogger("continuum.evaluation.langfuse_datasets");

type Maybe<T> = T | Promise<T>;

/** The part of the observability `LangfuseClient` wrapper this client calls. */
export interface LangfuseDatasetWrapper {
  getDataset(name: string): Maybe<unknown>;
  createDataset(
    name: string,
    options: { description?: string | null; metadata?: Record<string, unknown> | null },
  ): Maybe<unknown>;
  createDatasetItem(
    datasetName: string,
    options: {
      input: unknown;
      expected_output?: unknown;
      metadata?: Record<string, unknown> | null;
    },
  ): Maybe<unknown>;
  score(options: {
    trace_id: string;
    observation_id?: string | null;
    name: string;
    value: number;
    comment?: string | null;
    data_type?: string | null;
  }): unknown;
  /** The raw `langfuse` SDK client. */
  readonly client?: unknown;
  readonly _client?: unknown;
}

interface RawDatasetItem {
  id?: unknown;
  link(
    trace: { id: string },
    runName: string,
    options: { description?: string; metadata: Record<string, unknown> },
  ): Maybe<unknown>;
}
interface RawLangfuse {
  getDataset(name: string): Promise<{ items: RawDatasetItem[] }>;
  fetchTrace(traceId: string): Promise<unknown>;
}

/** Options of {@link LangfuseDatasetClient.linkRun}. */
export interface LinkRunOptions {
  traceId: string;
  runName: string;
  runDescription?: string | null;
  runMetadata?: Record<string, unknown> | null;
}

/**
 * High-level client for managing Langfuse Datasets and uploading eval scores. Every method is safe
 * to call when Langfuse is disabled or not configured: it logs at debug level and returns a safe
 * default (null / empty list).
 *
 * @param datasetName Langfuse dataset name (created if it does not exist).
 * @param options.langfuseClient Inject a LangfuseClient wrapper directly; otherwise it is
 *   resolved lazily from the container's `langfuseClient`.
 */
export class LangfuseDatasetClient {
  private readonly _datasetName: string;
  private _lf: LangfuseDatasetWrapper | null;

  constructor(
    datasetName: string,
    options: { langfuseClient?: LangfuseDatasetWrapper | null } = {},
  ) {
    this._datasetName = datasetName;
    this._lf = options.langfuseClient ?? null;
  }

  /** Lazily resolve the LangfuseClient from the container. */
  _client(): LangfuseDatasetWrapper | null {
    if (this._lf != null) return this._lf;
    try {
      this._lf = (locateContainer().langfuseClient as LangfuseDatasetWrapper | null) ?? null;
    } catch (e) {
      logger.debug("LangfuseDatasetClient: could not get container: %s", e);
    }
    return this._lf;
  }

  /** Create the dataset if it does not exist; returns the dataset, or null when Langfuse is disabled. */
  async ensureDatasetExists(
    options: { description?: string | null; metadata?: Record<string, unknown> | null } = {},
  ): Promise<unknown> {
    const client = this._client();
    if (client == null) {
      logger.debug("LangfuseDatasetClient: Langfuse not configured, skipping");
      return null;
    }
    const existing = await client.getDataset(this._datasetName);
    if (existing != null) {
      logger.debug("LangfuseDatasetClient: dataset '%s' already exists", this._datasetName);
      return existing;
    }
    const dataset = await client.createDataset(this._datasetName, {
      description: options.description ?? null,
      metadata: options.metadata ?? null,
    });
    logger.info("LangfuseDatasetClient: created dataset '%s'", this._datasetName);
    return dataset;
  }

  /**
   * Upload an EvalCase as a dataset item (`extraMetadata` is merged with the case metadata).
   * Returns the item id, or null when Langfuse is disabled.
   */
  async uploadCase(
    evalCase: EvalCase,
    options: { extraMetadata?: Record<string, unknown> | null } = {},
  ): Promise<string | null> {
    const client = this._client();
    if (client == null) return null;
    const metadata = {
      ...evalCase.metadata,
      ...(options.extraMetadata ?? {}),
      case_id: evalCase.case_id,
    };
    const item = (await client.createDatasetItem(this._datasetName, {
      input: { input_text: evalCase.input_text, context: evalCase.context },
      expected_output: evalCase.expected_output,
      metadata,
    })) as { id?: unknown } | null | undefined;
    if (item == null) return null;
    const itemId = pyStr(item.id || "");
    logger.debug("LangfuseDatasetClient: uploaded case '%s' → item '%s'", evalCase.case_id, itemId);
    return itemId || null;
  }

  /** Upload several EvalCases; returns `case_id → langfuse item id` for the uploaded ones. */
  async uploadBulkCases(
    cases: EvalCase[],
    options: { extraMetadata?: Record<string, unknown> | null } = {},
  ): Promise<Record<string, string>> {
    const mapping: Record<string, string> = {};
    for (const c of cases) {
      const itemId = await this.uploadCase(c, options);
      if (itemId) mapping[c.case_id] = itemId;
    }
    logger.info(
      "LangfuseDatasetClient: uploaded %s/%s cases to dataset '%s'",
      Object.keys(mapping).length,
      cases.length,
      this._datasetName,
    );
    return mapping;
  }

  /**
   * Link a completed agent trace to a dataset item as a named run (`DatasetItem.link`), for
   * side-by-side comparison across agent versions. Errors are logged, never thrown.
   */
  async linkRun(datasetItemId: string, options: LinkRunOptions): Promise<void> {
    const client = this._client();
    if (client == null) return;
    const raw = (client.client || client._client) as RawLangfuse | null | undefined;
    if (raw == null) {
      logger.debug(
        "LangfuseDatasetClient.link_run: raw Langfuse client not available. " +
          "Tried 'client' and '_client' attributes.",
      );
      return;
    }
    try {
      const dataset = await raw.getDataset(this._datasetName);
      const item = dataset.items.find((i) => String(i?.id ?? "") === datasetItemId);
      if (item === undefined) {
        logger.warning(
          "LangfuseDatasetClient.link_run: item '%s' not found in dataset '%s'",
          datasetItemId,
          this._datasetName,
        );
        return;
      }
      await raw.fetchTrace(options.traceId); // Python get_trace: fails for an unknown trace
      await item.link({ id: options.traceId }, options.runName, {
        description: options.runDescription ?? undefined,
        metadata: options.runMetadata || {},
      });
      logger.debug(
        "LangfuseDatasetClient: linked trace '%s' to item '%s' as run '%s'",
        options.traceId,
        datasetItemId,
        options.runName,
      );
    } catch (e) {
      logger.warning("LangfuseDatasetClient.link_run failed: %s", e);
    }
  }

  /**
   * Push every criterion score of `result` to Langfuse as `<evaluator_name>/<criterion>`, plus
   * `<evaluator_name>/overall` when there is an overall score.
   */
  async uploadScores(
    result: EvalResult,
    options: { traceId: string; observationId?: string | null },
  ): Promise<void> {
    const client = this._client();
    if (client == null) return;
    const { traceId, observationId = null } = options;
    for (const cs of result.scores) {
      await client.score({
        trace_id: traceId,
        observation_id: observationId,
        name: `${result.evaluator_name}/${cs.criterion}`,
        value: cs.score,
        comment: cs.reasoning || null,
        data_type: "NUMERIC",
      });
    }
    if (result.overall_score !== null) {
      await client.score({
        trace_id: traceId,
        observation_id: observationId,
        name: `${result.evaluator_name}/overall`,
        value: result.overall_score,
        comment: `passed=${result.overall_passed ? "True" : "False"}`,
        data_type: "NUMERIC",
      });
    }
    logger.debug(
      "LangfuseDatasetClient: uploaded %s scores (+ overall) to trace '%s'",
      result.scores.length,
      traceId,
    );
  }

  /** Download dataset items as EvalCases (`limit` caps the count); errors give `[]`. */
  async fetchCases(limit: number | null = null): Promise<EvalCase[]> {
    const client = this._client();
    if (client == null) return [];
    try {
      const dataset = (await client.getDataset(this._datasetName)) as {
        items: Record<string, unknown>[];
      } | null;
      if (dataset == null) {
        logger.warning("LangfuseDatasetClient: dataset '%s' not found", this._datasetName);
        return [];
      }
      const items = limit === null ? dataset.items : dataset.items.slice(0, limit);
      const cases = items.map((item) => {
        const rawInput = item.input || {};
        let inputText: string;
        let context: string[];
        if (isPlainObject(rawInput)) {
          inputText = pyStr(pyGet(rawInput, "input_text", ""));
          context = [...(pyGet(rawInput, "context", []) as Iterable<string>)];
        } else {
          inputText = pyStr(rawInput);
          context = [];
        }
        // The JS SDK spells it expectedOutput; Python's is expected_output.
        const expected = item.expectedOutput ?? item.expected_output;
        const metadata: Record<string, unknown> = {
          ...((item.metadata || {}) as Record<string, unknown>),
          langfuse_item_id: pyStr(item.id || ""),
        };
        return new EvalCase({
          input_text: inputText,
          expected_output: expected != null ? pyStr(expected) : null,
          context,
          metadata,
        });
      });
      logger.info(
        "LangfuseDatasetClient: fetched %s cases from dataset '%s'",
        cases.length,
        this._datasetName,
      );
      return cases;
    } catch (e) {
      logger.warning("LangfuseDatasetClient.fetch_cases failed: %s", e);
      return [];
    }
  }
}
