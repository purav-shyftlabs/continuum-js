// Port of the metrics exporters in continuum/observability/metrics.py (spec 06 §3.7): Prometheus
// push gateway (fetch), JSON file (node:fs), StatsD over UDP (node:dgram) and a composite. Node APIs
// load lazily, so on a runtime without them the exporter logs and returns false.
import {
  getLogger,
  isPlainObject,
  pyFixed,
  pyFloatRepr,
  pyIsoNow,
  pyJsonDumps,
  pyNumberRepr,
  pyStr,
} from "@shyftlabs/continuum-core";
import type {
  CustomMetricSummary,
  ErrorStats,
  LatencyStats,
  MetricsCollector,
  ModelUsage,
  TokenStats,
} from "./collector.js";
import { getMetricsCollector } from "./global.js";

const logger = getLogger("continuum.observability.metrics");

/** Metrics as {@link MetricsCollector.getSummary} returns them; every part is optional. */
export interface ExportableMetrics {
  latency?: Partial<LatencyStats>;
  tokens?: Partial<Omit<TokenStats, "by_model">> & {
    by_model?: Record<string, Partial<ModelUsage>>;
  };
  errors?: Partial<ErrorStats>;
  custom?: Record<string, Partial<CustomMetricSummary>>;
}

// A variable specifier: bundlers leave it alone (and keep `node:`), so edge builds stay clean.
const load = <T>(specifier: string): Promise<T> => import(specifier) as Promise<T>;

/** Python `str(int)`/`str(float)` for a count that is normally an int. */
const num = (v: number | undefined): string => pyNumberRepr(v ?? 0);

/**
 * Base class for metrics exporters.
 *
 * Exporters are responsible for sending metrics to external systems like Prometheus, StatsD,
 * CloudWatch, etc.
 */
export class MetricsExporter {
  /** Export metrics to the target system; true if export was successful. */
  async export(_metrics: ExportableMetrics): Promise<boolean> {
    throw new Error("Subclasses must implement export()");
  }

  /** Close any connections and cleanup resources. */
  async close(): Promise<void> {}
}

/** Options of {@link PrometheusExporter}. */
export interface PrometheusExporterOptions {
  /** Job name for grouping metrics (default "orchestrator"). */
  job_name?: string;
  instance?: string | null;
  username?: string | null;
  password?: string | null;
}

/** Prometheus push gateway exporter: exports metrics to a push gateway for scraping. */
export class PrometheusExporter extends MetricsExporter {
  gatewayUrl: string;
  jobName: string;
  instance: string | null;
  username: string | null;
  password: string | null;

  constructor(gatewayUrl: string, options: PrometheusExporterOptions = {}) {
    super();
    this.gatewayUrl = gatewayUrl.replace(/\/+$/, "");
    this.jobName = options.job_name ?? "orchestrator";
    this.instance = options.instance ?? null;
    this.username = options.username ?? null;
    this.password = options.password ?? null;
  }

  /** Format metrics in Prometheus exposition format (lines joined by "\n", no trailing newline). */
  _formatPrometheusMetrics(metrics: ExportableMetrics): string {
    const lines: string[] = [];
    const latency = metrics.latency ?? {};
    if ((latency.count ?? 0) > 0) {
      lines.push("# HELP orchestrator_latency_ms Request latency in milliseconds");
      lines.push("# TYPE orchestrator_latency_ms gauge");
      lines.push(`orchestrator_latency_mean_ms ${pyFixed(latency.mean_ms ?? 0, 2)}`);
      lines.push(`orchestrator_latency_p95_ms ${pyFixed(latency.p95_ms ?? 0, 2)}`);
      lines.push(`orchestrator_latency_p99_ms ${pyFixed(latency.p99_ms ?? 0, 2)}`);
      lines.push(`orchestrator_latency_count ${num(latency.count)}`);
    }
    const tokens = metrics.tokens ?? {};
    if ((tokens.total_tokens ?? 0) > 0) {
      lines.push("# HELP orchestrator_tokens_total Total tokens used");
      lines.push("# TYPE orchestrator_tokens_total counter");
      lines.push(`orchestrator_tokens_prompt_total ${num(tokens.total_prompt_tokens)}`);
      lines.push(`orchestrator_tokens_completion_total ${num(tokens.total_completion_tokens)}`);
      lines.push(`orchestrator_tokens_total ${num(tokens.total_tokens)}`);
      if (tokens.estimated_cost_usd) {
        lines.push("# HELP orchestrator_cost_usd Estimated cost in USD");
        lines.push("# TYPE orchestrator_cost_usd counter");
        lines.push(`orchestrator_cost_usd ${pyFixed(tokens.estimated_cost_usd, 6)}`);
      }
      for (const [model, usage] of Object.entries(tokens.by_model ?? {})) {
        lines.push(`orchestrator_tokens_by_model{model="${model}"} ${num(usage.total_tokens)}`);
        if (usage.cost_usd) {
          lines.push(
            `orchestrator_cost_by_model_usd{model="${model}"} ${pyFixed(usage.cost_usd, 6)}`,
          );
        }
      }
    }
    const errors = metrics.errors ?? {};
    lines.push("# HELP orchestrator_errors_total Total errors encountered");
    lines.push("# TYPE orchestrator_errors_total counter");
    lines.push(`orchestrator_errors_total ${num(errors.total_errors)}`);
    for (const [type, count] of Object.entries(errors.by_type ?? {})) {
      lines.push(`orchestrator_errors_by_type{type="${type}"} ${num(count)}`);
    }
    for (const [name, data] of Object.entries(metrics.custom ?? {})) {
      const metricName = `orchestrator_custom_${name.replaceAll("-", "_").replaceAll(".", "_")}`;
      lines.push(`# HELP ${metricName} Custom metric: ${name}`);
      lines.push(`# TYPE ${metricName} gauge`);
      // Python sums float values, so str() renders "3.0" (spec 06 §4.9 tolerance for int sums).
      lines.push(`${metricName} ${pyFloatRepr(data.sum ?? 0)}`);
    }
    return lines.join("\n");
  }

  /** Export metrics to the Prometheus push gateway. */
  override async export(metrics: ExportableMetrics): Promise<boolean> {
    try {
      const body = this._formatPrometheusMetrics(metrics);
      let url = `${this.gatewayUrl}/metrics/job/${this.jobName}`;
      if (this.instance) url += `/instance/${this.instance}`;
      const headers: Record<string, string> = { "Content-Type": "text/plain" };
      if (this.username && this.password) {
        headers.Authorization = `Basic ${btoa(`${this.username}:${this.password}`)}`;
      }
      const response = await fetch(url, { method: "POST", body, headers });
      if (response.status === 200 || response.status === 202) {
        logger.debug("Exported metrics to Prometheus: %s", url);
        return true;
      }
      logger.warning("Failed to export metrics to Prometheus: %s", response.status);
      return false;
    } catch (e) {
      logger.error("Error exporting metrics to Prometheus: %s", e);
      return false;
    }
  }
}

// Python json.dumps(indent=2, default=str): "," + newline between items, empty containers inline.
function dumpsIndented(v: unknown, pad: string): string {
  const inner = `${pad}  `;
  if (Array.isArray(v) && v.length > 0) {
    return `[\n${v.map((x) => inner + dumpsIndented(x, inner)).join(",\n")}\n${pad}]`;
  }
  if (isPlainObject(v) && Object.keys(v).length > 0) {
    const items = Object.entries(v).map(
      ([k, x]) => `${inner}${pyJsonDumps(k)}: ${dumpsIndented(x, inner)}`,
    );
    return `{\n${items.join(",\n")}\n${pad}}`;
  }
  return pyJsonDumps(v, { default: pyStr });
}

/** Options of {@link JSONFileExporter}. */
export interface JSONFileExporterOptions {
  /** Append to the file as a list of timestamped records (default true); false overwrites. */
  append?: boolean;
  /** Format JSON with indentation (default true). */
  pretty?: boolean;
}

/** Export metrics to a JSON file, for debugging, local development or file-based monitoring. */
export class JSONFileExporter extends MetricsExporter {
  filePath: string;
  append: boolean;
  pretty: boolean;

  constructor(filePath: string, options: JSONFileExporterOptions = {}) {
    super();
    this.filePath = filePath;
    this.append = options.append ?? true;
    this.pretty = options.pretty ?? true;
  }

  /** The file text to write, given the current file text (null when there is no file). */
  _render(existing: string | null, record: { timestamp: string; metrics: unknown }): string {
    let data: unknown;
    if (this.append && existing !== null) {
      // shortcut: JSON.parse rejects Python's NaN/Infinity literals (then the file restarts as
      // [record]) and reorders integer-like keys; Python never writes either for metrics.
      try {
        const parsed: unknown = JSON.parse(existing);
        data = Array.isArray(parsed) ? [...parsed, record] : [parsed, record];
      } catch {
        data = [record];
      }
    } else {
      data = this.append ? [record] : record;
    }
    return this.pretty ? dumpsIndented(data, "") : pyJsonDumps(data, { default: pyStr });
  }

  /** Export metrics to the JSON file. */
  override async export(metrics: ExportableMetrics): Promise<boolean> {
    try {
      const fs = await load<typeof import("node:fs/promises")>("node:fs/promises");
      const path = await load<typeof import("node:path")>("node:path");
      const record = { timestamp: pyIsoNow(), metrics };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      let existing: string | null = null;
      if (this.append) {
        try {
          existing = await fs.readFile(this.filePath, "utf8");
        } catch (e) {
          if ((e as { code?: string }).code !== "ENOENT") throw e;
        }
      }
      await fs.writeFile(this.filePath, this._render(existing, record), "utf8");
      logger.debug("Exported metrics to JSON file: %s", this.filePath);
      return true;
    } catch (e) {
      logger.error("Error exporting metrics to JSON file: %s", e);
      return false;
    }
  }
}

/** Options of {@link StatsD_Exporter}. */
export interface StatsDExporterOptions {
  /** StatsD server host (default "localhost"). */
  host?: string;
  /** StatsD server port (default 8125). */
  port?: number;
  /** Metric name prefix (default "orchestrator"). */
  prefix?: string;
}

/** StatsD metrics exporter: sends metrics to a StatsD server in one UDP datagram. */
export class StatsD_Exporter extends MetricsExporter {
  host: string;
  port: number;
  prefix: string;

  constructor(options: StatsDExporterOptions = {}) {
    super();
    this.host = options.host ?? "localhost";
    this.port = options.port ?? 8125;
    this.prefix = options.prefix ?? "orchestrator";
  }

  /** The datagram text (Python builds it inline in export()). */
  _formatMessages(metrics: ExportableMetrics): string {
    const p = this.prefix;
    const messages: string[] = [];
    const latency = metrics.latency ?? {};
    if ((latency.count ?? 0) > 0) {
      messages.push(`${p}.latency.mean:${pyFixed(latency.mean_ms ?? 0, 2)}|g`);
      messages.push(`${p}.latency.p95:${pyFixed(latency.p95_ms ?? 0, 2)}|g`);
      messages.push(`${p}.latency.p99:${pyFixed(latency.p99_ms ?? 0, 2)}|g`);
      messages.push(`${p}.latency.count:${num(latency.count)}|c`);
    }
    const tokens = metrics.tokens ?? {};
    if ((tokens.total_tokens ?? 0) > 0) {
      messages.push(`${p}.tokens.prompt:${num(tokens.total_prompt_tokens)}|c`);
      messages.push(`${p}.tokens.completion:${num(tokens.total_completion_tokens)}|c`);
      messages.push(`${p}.tokens.total:${num(tokens.total_tokens)}|c`);
      if (tokens.estimated_cost_usd) {
        // StatsD doesn't handle floats well, so multiply by 1M for precision
        messages.push(`${p}.cost.usd_micro:${num(Math.trunc(tokens.estimated_cost_usd * 1e6))}|c`);
      }
    }
    messages.push(`${p}.errors.total:${num(metrics.errors?.total_errors)}|c`);
    return messages.join("\n");
  }

  /** Export metrics to the StatsD server. */
  override async export(metrics: ExportableMetrics): Promise<boolean> {
    try {
      const dgram = await load<typeof import("node:dgram")>("node:dgram");
      const sock = dgram.createSocket("udp4");
      try {
        const data = this._formatMessages(metrics);
        await new Promise<void>((resolve, reject) => {
          sock.send(data, this.port, this.host, (err) => (err ? reject(err) : resolve()));
        });
      } finally {
        sock.close();
      }
      logger.debug("Exported metrics to StatsD: %s:%s", this.host, this.port);
      return true;
    } catch (e) {
      logger.error("Error exporting metrics to StatsD: %s", e);
      return false;
    }
  }
}

/** Alias of {@link StatsD_Exporter} with a JS-style name. */
export const StatsDExporter: typeof StatsD_Exporter = StatsD_Exporter;

/** Composite exporter that sends metrics to multiple destinations. */
export class CompositeExporter extends MetricsExporter {
  exporters: MetricsExporter[];

  constructor(exporters: MetricsExporter[]) {
    super();
    this.exporters = exporters;
  }

  /** Export metrics to all configured exporters; true if any returned exactly true. */
  override async export(metrics: ExportableMetrics): Promise<boolean> {
    const results = await Promise.allSettled(this.exporters.map(async (e) => e.export(metrics)));
    const successCount = results.filter((r) => r.status === "fulfilled" && r.value === true).length;
    logger.debug("Exported metrics to %s/%s exporters", successCount, this.exporters.length);
    return successCount > 0;
  }

  /** Close all exporters (failures are ignored). */
  override async close(): Promise<void> {
    await Promise.allSettled(this.exporters.map(async (e) => e.close()));
  }
}

/** Options of {@link exportMetrics}. */
export interface ExportMetricsOptions {
  /** A specific collector (the global one if omitted). */
  collector?: MetricsCollector | null;
  /** Reset the collector after a successful export (default false). */
  reset_after_export?: boolean;
}

/**
 * Export metrics using the specified exporter. Convenience function for exporting metrics from the
 * global collector; returns true if export was successful.
 */
export async function exportMetrics(
  exporter: MetricsExporter,
  options: ExportMetricsOptions = {},
): Promise<boolean> {
  const collector = options.collector ?? getMetricsCollector();
  const success = await exporter.export(collector.getSummary());
  if (success && options.reset_after_export) collector.reset();
  return success;
}
