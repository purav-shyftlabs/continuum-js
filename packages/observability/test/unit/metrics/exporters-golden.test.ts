// TS-only: the exporters' real I/O paths against golden output from the Python SDK
// (conformance/fixtures/observability-metrics, spec 06 §3.7): the JSON file round trip through the
// file system, the StatsD datagram through a mocked node:dgram, and the Prometheus push via fetch.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  JSONFileExporter,
  PrometheusExporter,
  StatsD_Exporter,
  StatsDExporter,
} from "../../../src/metrics/index.js";
import { collector, golden, type Op } from "./golden.js";

const dgram = vi.hoisted(() => ({
  sent: [] as { data: string; port: number; host: string }[],
  closed: 0,
  error: null as Error | null,
}));

vi.mock("node:dgram", () => ({
  createSocket: (type: string) => {
    if (type !== "udp4") throw new Error("expected udp4");
    return {
      send(data: string, port: number, host: string, cb: (err: Error | null) => void) {
        dgram.sent.push({ data, port, host });
        cb(dgram.error);
      },
      close() {
        dgram.closed += 1;
      },
    };
  },
}));

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "continuum-metrics-golden-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface JsonFileInput {
  ops: Op[];
  existing: string | null;
  append: boolean;
  pretty: boolean;
  now_ms: number;
}

describe("JSONFileExporter round trip with Python-written files", () => {
  it.each(golden<JsonFileInput>("json-file"))("$id", async ({ id, input, expected }) => {
    const path = join(dir, id, "sub", "metrics.json");
    if (input.existing !== null) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, input.existing, "utf8");
    }
    const summary = collector(input.ops).getSummary();
    vi.useFakeTimers({ toFake: ["Date"], now: input.now_ms });
    try {
      const exp = new JSONFileExporter(path, { append: input.append, pretty: input.pretty });
      expect(await exp.export(summary)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(await readFile(path, "utf8")).toBe(expected);
  });

  it("returns false when the path cannot be written", async () => {
    await writeFile(join(dir, "file"), "x");
    expect(await new JSONFileExporter(join(dir, "file", "m.json")).export({})).toBe(false);
  });
});

describe("StatsD_Exporter datagram", () => {
  const cases = golden<{ ops: Op[]; prefix: string }>("statsd");

  it.each(cases)("$id", async ({ input, expected }) => {
    dgram.sent.length = 0;
    const closed = dgram.closed;
    const exp = new StatsD_Exporter({ prefix: input.prefix });
    expect(await exp.export(collector(input.ops).getSummary())).toBe(true);
    expect(dgram.sent).toEqual([{ data: expected, port: 8125, host: "localhost" }]);
    expect(dgram.closed).toBe(closed + 1);
  });

  it("a send error returns false and still closes the socket", async () => {
    dgram.error = new Error("getaddrinfo ENOTFOUND");
    const closed = dgram.closed;
    try {
      expect(await new StatsDExporter({ host: "nowhere" }).export({})).toBe(false);
    } finally {
      dgram.error = null;
    }
    expect(dgram.closed).toBe(closed + 1);
  });
});

describe("PrometheusExporter push", () => {
  const cases = golden<{ ops: Op[] }>("prometheus");
  const opt = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: null });

  it("POSTs the golden text to the gateway URL with optional basic auth", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...cases),
        fc.webUrl({ withQueryParameters: false, withFragments: false }),
        fc.stringMatching(/^\/{0,3}$/),
        fc.stringMatching(/^[a-z_]{1,10}$/),
        opt(fc.stringMatching(/^[a-z0-9-]{0,8}$/)),
        opt(fc.string({ unit: "binary-ascii", maxLength: 6 })),
        opt(fc.string({ unit: "binary-ascii", maxLength: 6 })),
        fc.constantFrom(200, 202, 204, 400, 500),
        async (c, base, slashes, job, instance, username, password, status) => {
          const fetch = vi.fn(async () => new Response(null, { status }));
          vi.stubGlobal("fetch", fetch);
          const exp = new PrometheusExporter(base.replace(/\/+$/, "") + slashes, {
            job_name: job,
            instance,
            username,
            password,
          });
          const ok = await exp.export(collector(c.input.ops).getSummary());
          expect(ok).toBe(status === 200 || status === 202);
          const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
          const suffix = instance ? `/instance/${instance}` : "";
          expect(url).toBe(`${base.replace(/\/+$/, "")}/metrics/job/${job}${suffix}`);
          expect(init.method).toBe("POST");
          expect(init.body).toBe(c.expected);
          const headers = init.headers as Record<string, string>;
          expect(headers["Content-Type"]).toBe("text/plain");
          const auth =
            username && password ? `Basic ${btoa(`${username}:${password}`)}` : undefined;
          expect(headers.Authorization).toBe(auth);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("a network error returns false", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    expect(await new PrometheusExporter("http://localhost:9091").export({})).toBe(false);
  });
});
